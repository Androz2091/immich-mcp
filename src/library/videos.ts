import { setMaxListeners } from "node:events";
import { ImmichMcpError, InputError, toImmichError } from "../errors.js";
import type { ImmichClient } from "../immich/client.js";
import type { Asset, ImageBytes } from "../immich/types.js";
import { type Ffmpeg, whenDecoderFree } from "../video/ffmpeg.js";
import { type Picture, drawTime, parsePpm, sheet } from "../video/picture.js";
import { withVideoSource } from "../video/source.js";
import { type Span, clock, labels, parseTime, spread } from "../video/times.js";
import { mapLimit } from "./mapLimit.js";

/** Most videos one call looks into. */
export const MAX_VIEW_VIDEOS = 10;
/** Videos worked on at a time, so that those cut off by the deadline are few. */
const VIDEOS_AT_ONCE = 2;
/** How long one call may take, below the minute after which common clients give up. */
export const VIEW_VIDEOS_MS = 40_000;

/** Making the image of the frames takes well under a second. */
const ENCODE_MS = 10_000;

/** The longer side of a picture: one shown alone, one of a sheet, one of a sheet among others. */
const SINGLE_PX = 1440;
const SHEET_PX = 512;
const SMALL_SHEET_PX = 288;

/** How close frames of a whole video may be, in seconds, and those of a part looked at closely. */
const CLOSEST_S = 0.5;
const CLOSEST_IN_PART_S = 0.1;

/**
 * The only file formats ffmpeg may take a video for. It also knows playlists, which name further
 * files and addresses to open: a "video" that is one must not make this server fetch them.
 */
const CONTAINERS =
  "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,mpegts,mpeg,mpegvideo,flv,asf,mxf,ogg";
/** A little more than 8K. A file that claims to be larger would take all the memory. */
const MAX_PIXELS = 36_000_000;

/** What to look at: the whole video, the part between two times, or one moment. */
export interface VideoMoments {
  from?: string;
  to?: string;
  at?: string;
}

/** The frames of one video, in one image. */
export interface VideoFrames {
  image: ImageBytes;
  /** When each frame is, in the order they are shown. */
  times: string[];
  /** Times not shown because the call ran out of time: nothing is wrong with the video. */
  late: string[];
  /** Times where the file has no picture that can be read. */
  unreadable: string[];
  /** How long the whole video is; absent when Immich does not know. */
  length?: string;
}

/** One video of a `viewVideos` call: its frames, or why there are none. */
export type ViewedVideo = { id: string; frames: VideoFrames } | { id: string; reason: string };

/** Reads the frames at the moments asked for. */
export function videoFrames(
  client: ImmichClient,
  asset: Asset,
  moments: VideoMoments,
  ffmpeg: Ffmpeg,
  signal: AbortSignal,
): Promise<VideoFrames> {
  const seconds = lengthOf(asset);
  if (moments.at !== undefined) {
    if (moments.from !== undefined || moments.to !== undefined) {
      throw new InputError("at shows one moment: give it without from and to.");
    }
    const at = inVideo(moments.at, seconds);
    return framesAt(client, asset, [at], SINGLE_PX, ffmpeg, signal);
  }
  const part = moments.from !== undefined || moments.to !== undefined;
  const span = part ? partOf(moments, seconds) : { from: 0, to: seconds ?? 0 };
  const times = spread(span, part ? CLOSEST_IN_PART_S : CLOSEST_S);
  return framesAt(client, asset, times, SHEET_PX, ffmpeg, signal);
}

/**
 * The frames of several videos, small, in the order asked. A video that cannot be read is reported
 * in its place and never costs the others; only a rejected key, or not one video read, throws.
 */
export async function severalVideos(
  client: ImmichClient,
  ids: string[],
  ffmpeg: Ffmpeg,
  signal: AbortSignal,
): Promise<ViewedVideo[]> {
  const unique = [...new Set(ids)];
  const errors: ImmichMcpError[] = [];
  const view = async (id: string): Promise<ViewedVideo> => {
    try {
      signal.throwIfAborted();
      const asset = await client.until(signal).getAsset(id);
      const times = spread({ from: 0, to: lengthOf(asset) ?? 0 }, CLOSEST_S);
      return { id, frames: await framesAt(client, asset, times, SMALL_SHEET_PX, ffmpeg, signal) };
    } catch (err) {
      const error = toImmichError(err);
      errors.push(error);
      return { id, reason: signal.aborted ? "not read in time; ask for it again" : error.message };
    }
  };

  const viewed = await mapLimit(unique, VIDEOS_AT_ONCE, view);
  const refused = errors.find((err) => err.code === "AUTH_FAILED" || err.code === "FORBIDDEN");
  if (refused || errors.length === unique.length) throw refused ?? errors[0];
  return viewed;
}

/** A signal for one call, that many readers may listen to. */
export function deadline(ms: number): AbortSignal {
  const signal = AbortSignal.timeout(ms);
  setMaxListeners(0, signal);
  return signal;
}

/** The seconds a video lasts, if Immich knows. Throws for anything that is not a video. */
function lengthOf(asset: Asset): number | undefined {
  if (asset.type !== "VIDEO") {
    throw new InputError("Not a video: use view_photo or view_photos to see a photo.");
  }
  return asset.duration ? asset.duration / 1000 : undefined;
}

function inVideo(text: string, seconds: number | undefined): number {
  const time = parseTime(text);
  if (seconds !== undefined && time > Math.ceil(seconds)) {
    throw new InputError(`"${text}" is past the end: this video lasts ${clock(seconds)}.`);
  }
  return Math.min(time, seconds ?? time);
}

function partOf({ from, to }: VideoMoments, seconds: number | undefined): Span {
  if (to === undefined && seconds === undefined) {
    throw new InputError("Immich does not know how long this video lasts: give to as well.");
  }
  const start = from === undefined ? 0 : inVideo(from, seconds);
  // A `to` past the end means up to the end.
  const end =
    to === undefined
      ? (seconds as number)
      : Math.min(parseTime(to), seconds ?? Number.POSITIVE_INFINITY);
  if (start >= end) {
    throw new InputError(
      `from (${clock(start)}) must be before to (${clock(end)}). For one moment, use at.`,
    );
  }
  return { from: start, to: end };
}

async function framesAt(
  client: ImmichClient,
  asset: Asset,
  times: number[],
  px: number,
  ffmpeg: Ffmpeg,
  signal: AbortSignal,
): Promise<VideoFrames> {
  const pictures = await withVideoSource(client.until(signal), asset.id, async (url) => {
    const errors: unknown[] = [];
    const read = async (time: number) => {
      try {
        return await whenDecoderFree(() => frameAt(url, time, px, ffmpeg, signal));
      } catch (err) {
        errors.push(err);
        return signal.aborted ? "late" : "unreadable";
      }
    };
    const found = await Promise.all(times.map(read));
    if (errors.length === times.length) throw errors[0];
    return found;
  });

  const names = labels(times);
  const shown = pictures.flatMap((picture, index) =>
    typeof picture === "string" ? [] : [{ picture, name: names[index] }],
  );
  if (times.length > 1) for (const { picture, name } of shown) drawTime(picture, name);
  const length = lengthOf(asset);
  return {
    image: await encode(sheet(shown.map(({ picture }) => picture)), ffmpeg),
    times: shown.map(({ name }) => name),
    late: names.filter((_, index) => pictures[index] === "late"),
    unreadable: names.filter((_, index) => pictures[index] === "unreadable"),
    ...(length === undefined ? {} : { length: clock(length) }),
  };
}

/** The picture a player would show at that second, turned upright and scaled down. */
async function frameAt(
  url: string,
  seconds: number,
  px: number,
  ffmpeg: Ffmpeg,
  signal: AbortSignal,
): Promise<Picture> {
  signal.throwIfAborted();
  // By the shape it is displayed in (`dar`): old cameras recorded pixels that are not square.
  const longer = `min(${px},if(gte(dar,1),iw*sar,ih))`;
  const width = `trunc(${longer}*min(dar,1)/2)*2`;
  const height = `trunc(${longer}/max(dar,1)/2)*2`;
  const output = await ffmpeg(
    [
      ["-protocol_whitelist", "http,tcp"],
      ["-format_whitelist", CONTAINERS],
      ["-max_pixels", String(MAX_PIXELS)],
      ["-threads", "1"],
      // Jump to the last key frame before that second, and decode from there.
      ["-noaccurate_seek", "-ss", seconds.toFixed(3)],
      ["-i", url],
      ["-an", "-sn", "-dn"],
      // `fps` picks the last frame that began by then, not the next one. `tpad` holds the last
      // frame: a screen recording can end with one that stays for minutes.
      [
        "-vf",
        `tpad=stop=-1:stop_mode=clone,fps=1000:start_time=0,scale='${width}':'${height}',setsar=1`,
      ],
      ["-frames:v", "1", "-c:v", "ppm", "-f", "image2pipe", "pipe:1"],
    ].flat(),
    { signal },
  );
  const picture = parsePpm(output);
  if (!picture) {
    throw new ImmichMcpError(
      "UPSTREAM_ERROR",
      `No picture can be read at ${clock(seconds)}. The file may be incomplete, damaged or without any picture.`,
    );
  }
  return picture;
}

/** Not held to the time of the call: the frames read by then are shown even when it is up. */
async function encode(picture: Picture, ffmpeg: Ffmpeg): Promise<ImageBytes> {
  const data = await ffmpeg(
    [
      ["-f", "rawvideo", "-pixel_format", "rgb24"],
      ["-video_size", `${picture.width}x${picture.height}`, "-i", "pipe:0"],
      ["-frames:v", "1", "-pix_fmt", "yuvj420p", "-q:v", "3", "-f", "mjpeg", "pipe:1"],
    ].flat(),
    { input: picture.rgb, signal: AbortSignal.timeout(ENCODE_MS) },
  );
  return { mimeType: "image/jpeg", data };
}
