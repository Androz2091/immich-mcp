import { spawn } from "node:child_process";
import { ImmichMcpError } from "../errors.js";

/** Runs ffmpeg and resolves to what it wrote to stdout. Tests pass a stand-in. */
export type Ffmpeg = (
  args: string[],
  options?: { input?: Uint8Array; signal?: AbortSignal },
) => Promise<Buffer>;

/** How much of what ffmpeg complained about is kept, for the error. */
const STDERR_CHARS = 2_000;

export const runFfmpeg: Ffmpeg = (args, { input, signal } = {}) =>
  new Promise((resolve, reject) => {
    const child = spawn("ffmpeg", ["-hide_banner", "-nostdin", "-loglevel", "error", ...args], {
      // Only what finds the program. ffmpeg parses files that other people may have sent, and this
      // server's environment holds its secrets.
      env: { PATH: process.env.PATH },
      stdio: "pipe",
      signal,
      killSignal: "SIGKILL",
    });
    const stdout: Buffer[] = [];
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-STDERR_CHARS);
    });
    // ffmpeg may stop before it has read everything; how it ended says whether that matters.
    child.stdin.on("error", () => undefined);
    child.stdin.end(input);

    child.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") {
        reject(
          new ImmichMcpError(
            "CONFIG_INVALID",
            "ffmpeg is not installed where this server runs, and looking into videos needs it. " +
              "The container image has it; from source, install ffmpeg and start the server again. " +
              "view_photo still shows a video's poster frame.",
          ),
        );
      } else {
        reject(err);
      }
    });
    child.on("close", (code) => {
      if (code === 0) resolve(Buffer.concat(stdout));
      else reject(new ImmichMcpError("UPSTREAM_ERROR", `ffmpeg failed: ${reason(stderr)}`));
    });
  });

/** ffmpeg's last complaint, without the address it read from or its internal pointers. */
function reason(stderr: string): string {
  const last = stderr.trim().split("\n").pop() ?? "";
  return last.replace(/https?:\/\/\S+/g, "the video").replace(/ @ 0x[0-9a-f]+/g, "") || "no reason";
}

/**
 * How many videos frames are decoded from at once, over every call: each takes up to a core and,
 * for 4K, some 130 MB.
 */
const MAX_DECODERS = 3;
let decoding = 0;
const waiting: (() => void)[] = [];

/** Runs `decode` when one of the few decoder slots is free, first come first served. */
export async function whenDecoderFree<T>(decode: () => Promise<T>): Promise<T> {
  if (decoding < MAX_DECODERS) decoding++;
  // The one that finishes hands its slot over, so `decoding` stays as it is.
  else await new Promise<void>((resolve) => waiting.push(resolve));
  try {
    return await decode();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else decoding--;
  }
}
