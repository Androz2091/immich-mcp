import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream } from "node:stream/web";
import { ImmichMcpError } from "../errors.js";
import type { ImmichClient } from "../immich/client.js";

/** What ffmpeg needs to know about an answer to seek in the file. */
const PASSED_ON = ["content-type", "content-length", "content-range", "accept-ranges"];
/** How much of a video is asked of Immich at a time. */
const PIECE_BYTES = 1024 * 1024;

/**
 * Lends one video to ffmpeg, at an address on the loopback interface that only `use` knows and
 * that is gone when it is done. What ffmpeg reads there is read from Immich at that moment.
 *
 * ffmpeg has to seek, which it cannot do in a pipe, and one moment of a large video costs a few
 * requests this way instead of the whole file. Giving it Immich's own address would put the API
 * key on its command line, where other programs on the machine can read it.
 */
export async function withVideoSource<T>(
  client: ImmichClient,
  id: string,
  use: (url: string) => Promise<T>,
): Promise<T> {
  const path = `/${randomUUID()}`;
  let failure: unknown;

  const answer = async (range: string | undefined, res: ServerResponse) => {
    // ffmpeg hangs up as soon as it has what it wants, long before the end of the file.
    const hungUp = new AbortController();
    res.once("close", () => hungUp.abort());
    const play = (part?: string) => client.until(hungUp.signal).playVideo(id, part);
    try {
      const from = Number(/^bytes=(\d+)-$/.exec(range ?? "")?.[1] ?? Number.NaN);
      const video = await play(Number.isNaN(from) ? range : piece(from));
      const headers = Object.fromEntries(
        PASSED_ON.flatMap((name) => {
          const value = video.headers.get(name);
          return value ? [[name, value] as const] : [];
        }),
      );
      const size = Number(/\/(\d+)$/.exec(headers["content-range"] ?? "")?.[1] ?? Number.NaN);
      if (video.status === 206 && from < size) {
        headers["content-length"] = String(size - from);
        headers["content-range"] = `bytes ${from}-${size - 1}/${size}`;
        res.writeHead(206, headers);
        await pipeline(restOf(video, from, size, play), res);
        return;
      }
      res.writeHead(video.status, headers);
      if (!video.body) res.end();
      else await pipeline(Readable.fromWeb(video.body as ReadableStream), res);
    } catch (err) {
      if (hungUp.signal.aborted) return;
      failure ??= err;
      if (res.headersSent) res.destroy();
      else res.writeHead(502).end();
    }
  };

  const server = createServer((req, res) => {
    if (req.method === "GET" && req.url === path) void answer(req.headers.range, res);
    else res.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    return await use(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`);
  } catch (err) {
    // What Immich refused explains more than ffmpeg's "server returned 502".
    throw failure ?? err;
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

const piece = (from: number) => `bytes=${from}-${from + PIECE_BYTES - 1}`;

/**
 * A video from one byte to its end, asked of Immich piece by piece as ffmpeg takes it. ffmpeg
 * always wants everything up to the end, reads a few frames and hangs up. Asked for that, Immich
 * would send, and read from its disk, many times what is used before it notices.
 */
async function* restOf(
  first: Response,
  from: number,
  size: number,
  play: (part: string) => Promise<Response>,
): AsyncGenerator<Uint8Array> {
  let video = first;
  for (let at = from; ; video = await play(piece(at))) {
    const start = at;
    if (video.status === 206 && video.body) {
      for await (const chunk of video.body as ReadableStream<Uint8Array>) {
        at += chunk.length;
        yield chunk;
      }
    }
    if (at >= size) return;
    if (at === start) {
      throw new ImmichMcpError("UPSTREAM_ERROR", "Immich stopped sending the video.", true);
    }
  }
}
