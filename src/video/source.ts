import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream } from "node:stream/web";
import type { ImmichClient } from "../immich/client.js";

/** What ffmpeg needs to know about an answer to seek in the file. */
const PASSED_ON = ["content-type", "content-length", "content-range", "accept-ranges"];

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
    try {
      const video = await client.until(hungUp.signal).playVideo(id, range);
      const headers = PASSED_ON.flatMap((name) => {
        const value = video.headers.get(name);
        return value ? [[name, value] as const] : [];
      });
      res.writeHead(video.status, Object.fromEntries(headers));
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
