import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ImmichMcpError, InputError, toImmichError } from "../errors.js";
import { ImmichClient } from "../immich/client.js";
import { PhotoLibrary } from "../library/PhotoLibrary.js";
import { type Ffmpeg, runFfmpeg } from "../video/ffmpeg.js";
import { type Picture, drawTime, parsePpm, sheet } from "../video/picture.js";
import { clock, labels, parseTime, spread } from "../video/times.js";
import { ASSETS, BASE, IDS, asset, fakeImmich, stall } from "./fakeImmich.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

function setup(ffmpeg?: Ffmpeg) {
  const fake = fakeImmich();
  const client = new ImmichClient({ baseUrl: BASE, apiKey: "k", timeoutMs: 30_000 }, fake.fetch);
  const options = { publicUrl: BASE, timeZone: "UTC", ffmpeg };
  return { fake, library: new PhotoLibrary(client, options) };
}

const id = (n: number) => `99999999-0000-4000-8000-${String(n).padStart(12, "0")}`;
const video = (n: number, duration: number | null = 60_000) =>
  asset({ id: id(n), type: "VIDEO", originalFileName: `VID_${n}.mp4`, duration });

const flat = (width: number, height: number, value = 128): Picture => ({
  width,
  height,
  rgb: new Uint8Array(width * height * 3).fill(value),
});
const pixel = ({ width, rgb }: Picture, x: number, y: number) => [
  ...rgb.subarray((y * width + x) * 3, (y * width + x) * 3 + 3),
];
const ppm = ({ width, height, rgb }: Picture) =>
  Buffer.concat([Buffer.from(`P6\n${width} ${height}\n255\n`), rgb]);

/** Stands in for ffmpeg: a grey frame for every moment asked, and "sheet" for the image of them. */
function fakeFfmpeg(frame: (seconds: number, signal?: AbortSignal) => unknown = () => undefined) {
  const seeks: number[] = [];
  const run: Ffmpeg = async (args, { input, signal } = {}) => {
    signal?.throwIfAborted();
    if (input) return Buffer.from("sheet");
    const seconds = Number(args[args.indexOf("-ss") + 1]);
    seeks.push(seconds);
    await frame(seconds, signal);
    return ppm(flat(16, 8));
  };
  return { run, seeks };
}

describe("times in a video", () => {
  it("spreads frames over the middle of equal parts", () => {
    expect(spread({ from: 0, to: 90 }, 0.5)).toEqual([5, 15, 25, 35, 45, 55, 65, 75, 85]);
    expect(spread({ from: 10, to: 19 }, 0.1)[0]).toBe(10.5);
  });

  it("takes fewer frames where they would show the same thing again", () => {
    expect(spread({ from: 0, to: 2 }, 0.5)).toEqual([0.25, 0.75, 1.25, 1.75]);
    expect(spread({ from: 0, to: 0.2 }, 0.5)).toEqual([0.1]);
    expect(spread({ from: 0, to: 0 }, 0.5)).toEqual([0]);
  });

  it("reads seconds and clock times, and nothing else", () => {
    expect(["90", "12.5", "1:30", "0:05.2", "1:02:03"].map(parseTime)).toEqual([
      90, 12.5, 90, 5.2, 3723,
    ]);
    for (const wrong of ["1:75", "-1", "", "half", "1:2:3:4", "1:5"]) {
      expect(() => parseTime(wrong), wrong).toThrow(InputError);
    }
  });

  it("writes times as a player shows them, finer only when they would look the same", () => {
    expect([0, 59.96, 60, 3723].map((time) => clock(time))).toEqual([
      "0:00",
      "0:59",
      "1:00",
      "1:02:03",
    ]);
    expect(labels([5, 15, 65])).toEqual(["0:05", "0:15", "1:05"]);
    expect(labels([5.05, 5.15, 65])).toEqual(["0:05.0", "0:05.1", "1:05.0"]);
  });
});

describe("pictures", () => {
  it("reads what ffmpeg writes, and refuses what is cut short or something else", () => {
    const picture = flat(3, 2, 7);
    expect(parsePpm(new Uint8Array(ppm(picture)))).toEqual(picture);
    expect(parsePpm(ppm(picture).subarray(0, -1))).toBeUndefined();
    expect(parsePpm(Buffer.from("\x89PNG"))).toBeUndefined();
  });

  it("places pictures in reading order with white between them", () => {
    const all = sheet([10, 20, 30, 40].map((value) => flat(20, 10, value)));
    expect([all.width, all.height]).toEqual([46, 26]);
    const at = (x: number, y: number) => pixel(all, x, y)[0];
    expect([at(0, 0), at(45, 0), at(0, 25), at(45, 25)]).toEqual([10, 20, 30, 40]);
    expect([at(22, 5), at(5, 12)]).toEqual([255, 255]);
    expect(sheet([flat(20, 10)])).toEqual(flat(20, 10));
  });

  it("writes the time in the corner only, in black and white, even on a tiny picture", () => {
    const picture = flat(200, 100);
    drawTime(picture, "0:27");
    const corner = Array.from({ length: 22 * 54 }, (_, n) => pixel(picture, n % 54, (n / 54) | 0));
    expect(new Set(corner.map(String))).toEqual(new Set(["0,0,0", "255,255,255"]));
    expect(pixel(picture, 54, 0)).toEqual([128, 128, 128]);
    expect(pixel(picture, 0, 22)).toEqual([128, 128, 128]);
    expect(() => drawTime(flat(4, 2), "0:27")).not.toThrow();
  });
});

describe("viewVideo", () => {
  it("shows nine frames over the whole video, each with its time", async () => {
    const ffmpeg = fakeFfmpeg();
    const { library } = setup(ffmpeg.run);
    const { video, frames } = await library.viewVideo(IDS.video);
    expect(video.fileName).toBe("IMG_0003.MOV");
    expect(frames).toEqual({
      image: { mimeType: "image/jpeg", data: Buffer.from("sheet") },
      times: ["0:03", "0:10", "0:17", "0:24", "0:31", "0:38", "0:45", "0:52", "0:59"],
      late: [],
      unreadable: [],
      length: "1:03",
    });
    expect(ffmpeg.seeks).toHaveLength(9);
  });

  it("looks at one part, up to the end when to is past it", async () => {
    const ffmpeg = fakeFfmpeg();
    const { library } = setup(ffmpeg.run);
    const { frames } = await library.viewVideo(IDS.video, { from: "0:20", to: "0:29" });
    expect(frames.times[0]).toBe("0:20");
    expect(ffmpeg.seeks).toEqual([20.5, 21.5, 22.5, 23.5, 24.5, 25.5, 26.5, 27.5, 28.5]);
    await library.viewVideo(IDS.video, { from: "60", to: "2:00" });
    expect(Math.max(...ffmpeg.seeks)).toBeLessThan(63.29);
  });

  it("shows one moment alone", async () => {
    const ffmpeg = fakeFfmpeg();
    const { library } = setup(ffmpeg.run);
    expect((await library.viewVideo(IDS.video, { at: "0:27" })).frames.times).toEqual(["0:27"]);
    expect(ffmpeg.seeks).toEqual([27]);
  });

  it.each([
    ["a photo", IDS.beach, {}, /view_photo/],
    ["a time past the end", IDS.video, { at: "1:10" }, /lasts 1:03/],
    ["a part that ends before it starts", IDS.video, { from: "0:30", to: "0:20" }, /before to/],
    ["a moment and a part at once", IDS.video, { at: "0:10", from: "0:05" }, /without from/],
    ["something that is not an id", "VID_1.mp4", {}, /not a video id/],
  ])("refuses %s", async (_, video, moments, message) => {
    const ffmpeg = fakeFfmpeg();
    const { library } = setup(ffmpeg.run);
    const error = await library.viewVideo(video, moments).catch((err) => err);
    expect(error).toBeInstanceOf(InputError);
    expect(error.message).toMatch(message);
    expect(ffmpeg.seeks).toEqual([]);
  });

  it("names the frames it could not read, and fails when there is none", async () => {
    const broken = (from: number) =>
      fakeFfmpeg((seconds) => {
        if (seconds > from) throw new ImmichMcpError("UPSTREAM_ERROR", "ffmpeg failed: damaged");
      }).run;
    const { frames } = await setup(broken(50)).library.viewVideo(IDS.video);
    expect(frames.times).toHaveLength(7);
    expect([frames.unreadable, frames.late]).toEqual([["0:52", "0:59"], []]);
    await expect(setup(broken(-1)).library.viewVideo(IDS.video)).rejects.toThrow(/damaged/);
  });

  it("shows the frames it has when time runs out", async () => {
    const slow = fakeFfmpeg((seconds, signal) => (seconds > 20 ? stall({ signal }) : undefined));
    const { frames } = await setup(slow.run).library.viewVideo(IDS.video, {}, 200);
    expect(frames.times).toEqual(["0:03", "0:10", "0:17"]);
    // Not "unreadable": who sorts videos would take that for a damaged file.
    expect(frames.late).toEqual(["0:24", "0:31", "0:38", "0:45", "0:52", "0:59"]);
    expect(frames.unreadable).toEqual([]);

    const stuck = fakeFfmpeg((_, signal) => stall({ signal }));
    const error = await setup(stuck.run).library.viewVideo(IDS.video, {}, 200).catch(toImmichError);
    expect(error).toMatchObject({ retryable: true, message: expect.stringMatching(/in time/) });
  });

  it("starts with the first frame when Immich does not know how long the video is", async () => {
    const ffmpeg = fakeFfmpeg();
    const { fake, library } = setup(ffmpeg.run);
    fake.respond("GET", `/api/assets/${id(1)}`, () => Response.json(video(1, null)));
    const { frames } = await library.viewVideo(id(1));
    expect([frames.times, frames.length]).toEqual([["0:00"], undefined]);
    await expect(library.viewVideo(id(1), { from: "5" })).rejects.toThrow(/give to as well/);
    await library.viewVideo(id(1), { from: "10", to: "19" });
    expect(ffmpeg.seeks).toHaveLength(10);
  });
});

describe("viewVideos", () => {
  function library(ffmpeg: Ffmpeg, count: number) {
    const { fake, library } = setup(ffmpeg);
    for (let n = 0; n < count; n++) {
      fake.respond("GET", `/api/assets/${id(n)}`, () => Response.json(video(n)));
    }
    return { fake, library, ids: Array.from({ length: count }, (_, n) => id(n)) };
  }

  it("keeps the order asked, and reports what is not shown without losing the others", async () => {
    const { library: videos, ids } = library(fakeFfmpeg().run, 3);
    const viewed = await videos.viewVideos([ids[2], IDS.missing, ids[0], IDS.beach, ids[2]]);
    expect(viewed.map((one) => [one.id, "frames" in one || one.reason])).toEqual([
      [ids[2], true],
      [IDS.missing, "Not found or no asset.read access"],
      [ids[0], true],
      [IDS.beach, expect.stringContaining("view_photo")],
    ]);
  });

  it("fails as a whole when the key is refused, or no video can be shown", async () => {
    const { fake, library: videos, ids } = library(fakeFfmpeg().run, 2);
    await expect(videos.viewVideos([IDS.missing])).rejects.toThrow(/Not found/);
    fake.respond("GET", `/api/assets/${ids[0]}`, () => Response.json({}, { status: 401 }));
    await expect(videos.viewVideos(ids)).rejects.toMatchObject({ code: "AUTH_FAILED" });
  });

  it("decodes three frames at a time at most, over all calls", async () => {
    let now = 0;
    let most = 0;
    const ffmpeg = fakeFfmpeg(async () => {
      most = Math.max(most, ++now);
      await new Promise((resolve) => setTimeout(resolve, 1));
      now--;
    });
    const { library: videos, ids } = library(ffmpeg.run, 4);
    await Promise.all([videos.viewVideos(ids), videos.viewVideo(ids[0])]);
    expect(ffmpeg.seeks).toHaveLength(45);
    expect(most).toBe(3);
  });

  it("returns what it has when time runs out", async () => {
    const ffmpeg = fakeFfmpeg();
    const { fake, library: videos, ids } = library(ffmpeg.run, 2);
    fake.respond("GET", `/api/assets/${ids[1]}`, stall);
    const viewed = await videos.viewVideos(ids, 300);
    expect("frames" in viewed[0]).toBe(true);
    expect(viewed[1]).toEqual({ id: ids[1], reason: "not read in time; ask for it again" });
  });
});

it("says what to do when ffmpeg is not installed", async () => {
  vi.stubEnv("PATH", "/nowhere");
  await expect(runFfmpeg(["-version"])).rejects.toMatchObject({
    code: "CONFIG_INVALID",
    message: expect.stringContaining("install ffmpeg"),
  });
});

const missing = spawnSync("ffmpeg", ["-version"]).error !== undefined;

// CI installs ffmpeg: there these must run, and fail if it is gone.
describe.skipIf(missing && !process.env.CI)("with the real ffmpeg", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "immich-mcp-"));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  /** Red, then green, then blue, three seconds each, in 320 by 180. */
  function film(name: string, ...options: string[]): Buffer {
    const file = join(dir, name);
    // The noise makes files of a few megabytes, of which one frame is a small part.
    const colors = ["red", "lime", "blue"].flatMap((color) => [
      ...["-f", "lavfi", "-i"],
      `color=${color}:size=320x180:rate=10:duration=3,noise=alls=40:allf=t`,
    ]);
    const args = [...colors, "-filter_complex", "concat=n=3", ...options, file];
    const { status, stderr } = spawnSync("ffmpeg", ["-v", "error", "-y", ...args]);
    if (status !== 0) throw new Error(stderr.toString());
    return readFileSync(file);
  }

  /** Has the fake Immich play `data`, the way Immich does: whole, or the range asked for. */
  function playing(film: Uint8Array, { duration = 9_000, type = "video/mp4" } = {}) {
    const data = new Uint8Array(film);
    const { fake, library } = setup();
    fake.respond("GET", `/api/assets/${id(1)}`, () => Response.json(video(1, duration)));
    fake.respond("GET", `/api/assets/${id(1)}/video/playback`, (init) => {
      const range = /^bytes=(\d+)-(\d*)$/.exec(new Headers(init?.headers).get("range") ?? "");
      const headers = { "content-type": type, "accept-ranges": "bytes" };
      if (!range) return new Response(data, { headers });
      const start = Number(range[1]);
      const end = Math.min(range[2] ? Number(range[2]) : Number.POSITIVE_INFINITY, data.length - 1);
      return new Response(data.subarray(start, end + 1), {
        status: 206,
        headers: { ...headers, "content-range": `bytes ${start}-${end}/${data.length}` },
      });
    });
    return { fake, library };
  }

  async function decode(jpeg: Uint8Array): Promise<Picture> {
    const args = ["-f", "mjpeg", "-i", "pipe:0", "-c:v", "ppm", "-f", "image2pipe", "pipe:1"];
    return parsePpm(await runFfmpeg(args, { input: jpeg })) as Picture;
  }

  const color = (picture: Picture, x: number, y: number) => {
    const [red, green, blue] = pixel(picture, x, y).map((value) => value > 128);
    return red ? "red" : green ? "green" : blue ? "blue" : "none";
  };

  it("shows the frames at their times, whatever the distance between key frames", async () => {
    const { fake, library } = playing(film("one-key-frame.mp4", "-c:v", "mpeg4", "-g", "600"));
    const { frames } = await library.viewVideo(id(1));
    const picture = await decode(frames.image.data);
    expect([picture.width, picture.height]).toEqual([3 * 320 + 12, 3 * 180 + 12]);
    const rows = [90, 276, 462].map((y) => [160, 486, 812].map((x) => color(picture, x, y)));
    expect(rows).toEqual([Array(3).fill("red"), Array(3).fill("green"), Array(3).fill("blue")]);

    const plays = fake.callsTo("GET", `/api/assets/${id(1)}/video/playback`);
    expect(plays.length).toBeGreaterThanOrEqual(9);
    expect(plays.every((play) => play.headers.get("x-api-key") === "k")).toBe(true);
  });

  it("asks Immich for a piece at a time, however far ffmpeg could read", async () => {
    // One key frame: the last colors take the whole film, which is several pieces.
    const long = film("large.mp4", "-c:v", "mpeg4", "-g", "600", "-q:v", "1");
    expect(long.length).toBeGreaterThan(3 * 1024 * 1024);
    const { fake, library } = playing(long);
    const ends = await decode((await library.viewVideo(id(1), { at: "0:08" })).frames.image.data);
    expect(color(ends, 160, 90)).toBe("blue");

    const ranges = fake.callsTo("GET", `/api/assets/${id(1)}/video/playback`).map((play) =>
      /^bytes=(\d+)-(\d+)$/
        .exec(play.headers.get("range") ?? "")
        ?.slice(1)
        .map(Number),
    );
    expect(ranges.length).toBeGreaterThan(3);
    for (const range of ranges) expect(range && range[1] - range[0]).toBeLessThan(1024 * 1024);
  });

  it("says that a file cut short may be incomplete, and shows what is left of it", async () => {
    // Its index is at the front, as phones write it, and promises frames that are not there.
    const even = ["-c:v", "mpeg4", "-g", "5", "-q:v", "3"];
    const whole = film("whole.mp4", ...even, "-movflags", "+faststart");
    const { library } = playing(whole.subarray(0, whole.length * 0.6));
    const { frames } = await library.viewVideo(id(1));
    expect([frames.times[0], frames.unreadable.at(-1)]).toEqual(["0:00", "0:08"]);
    expect([...frames.times, ...frames.unreadable]).toHaveLength(9);
    expect([frames.times.length, frames.late]).toEqual([5, []]);
    await expect(library.viewVideo(id(1), { at: "0:08" })).rejects.toThrow(/0:08.*incomplete/);
  });

  it("holds the last frame up to the end, and turns what was filmed upright", async () => {
    film("lying.mp4", "-c:v", "mpeg4");
    const turned = join(dir, "turned.mp4");
    const turn = ["-display_rotation", "90", "-i", join(dir, "lying.mp4"), "-c", "copy", turned];
    spawnSync("ffmpeg", ["-v", "error", "-y", ...turn]);
    // The sound of a video can last longer than its pictures.
    const { library } = playing(readFileSync(turned), { duration: 12_000 });
    const picture = await decode(
      (await library.viewVideo(id(1), { at: "0:12" })).frames.image.data,
    );
    expect([picture.width, picture.height]).toEqual([180, 320]);
    expect(color(picture, 90, 160)).toBe("blue");
  });

  it("does not follow the addresses in a playlist that poses as a video", async () => {
    let visits = 0;
    const inside = createServer((_, res) => {
      visits++;
      res.end();
    }).listen(0, "127.0.0.1");
    await new Promise((resolve) => inside.once("listening", resolve));
    const address = `http://127.0.0.1:${(inside.address() as AddressInfo).port}/part.ts`;
    const playlist = `#EXTM3U\n#EXT-X-TARGETDURATION:9\n#EXTINF:9,\n${address}\n#EXT-X-ENDLIST\n`;
    // Older versions of ffmpeg follow any playlist, recent ones only what is served as one.
    const { library } = playing(Buffer.from(playlist), { type: "application/vnd.apple.mpegurl" });
    const error = await library.viewVideo(id(1)).catch((err) => err);
    inside.close();
    expect(error).toMatchObject({ code: "UPSTREAM_ERROR" });
    expect(error.message).not.toContain("127.0.0.1");
    expect(visits).toBe(0);
  });

  it("reports what Immich answered rather than what ffmpeg made of it", async () => {
    const { fake, library } = playing(Buffer.alloc(0));
    fake.respond("GET", `/api/assets/${id(1)}/video/playback`, () =>
      Response.json({ message: "Missing required permission: asset.view" }, { status: 403 }),
    );
    await expect(library.viewVideo(id(1))).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: expect.stringContaining("asset.view"),
    });
  });

  it("stops when time is up", async () => {
    const { fake, library } = playing(Buffer.alloc(0));
    fake.respond("GET", `/api/assets/${id(1)}/video/playback`, stall);
    const start = performance.now();
    await expect(library.viewVideo(id(1), {}, 300)).rejects.toThrow();
    expect(performance.now() - start).toBeLessThan(5_000);
  });

  it("does not hand its own environment, which holds secrets, to ffmpeg", async () => {
    // With this variable ffmpeg writes a log file, which shows whether it got the environment.
    const log = join(dir, "report.log");
    vi.stubEnv("FFREPORT", `file=${log}`);
    await runFfmpeg(["-f", "lavfi", "-i", "color=duration=1", "-f", "null", "-"]);
    expect(existsSync(log)).toBe(false);
  });
});
