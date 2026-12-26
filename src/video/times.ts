import { InputError } from "../errors.js";

/** Most frames one sheet holds: a 3 by 3 grid, large enough to see what each shows. */
export const MAX_FRAMES = 9;

/** The part of a video to look at, in seconds. */
export interface Span {
  from: number;
  to: number;
}

/**
 * Moments spread evenly over a span: the middle of each of as many equal parts, so neither the
 * black first frame nor the very end. Fewer than {@link MAX_FRAMES} when they would be closer
 * together than `closest` seconds and show the same thing again.
 */
export function spread({ from, to }: Span, closest: number): number[] {
  const count = Math.min(MAX_FRAMES, Math.max(1, Math.ceil((to - from) / closest)));
  const step = (to - from) / count;
  return Array.from({ length: count }, (_, index) => from + (index + 0.5) * step);
}

/** What a time argument looks like: seconds, `m:ss` or `h:mm:ss`, all with an optional fraction. */
export const TIME_PATTERN = "^(\\d+|\\d+:[0-5]\\d|\\d+:[0-5]\\d:[0-5]\\d)(\\.\\d+)?$";

export function parseTime(text: string): number {
  if (!new RegExp(TIME_PATTERN).test(text)) {
    throw new InputError(`"${text}" is not a time in a video. Write it as "1:05" or in seconds.`);
  }
  return text.split(":").reduce((total, part) => total * 60 + Number(part), 0);
}

/** `m:ss`, or `h:mm:ss` from an hour on, as players show it. With `tenths`, `m:ss.t`. */
export function clock(seconds: number, tenths = false): string {
  const unit = tenths ? 10 : 1;
  // Down, not to the nearest: at 59.96 s a player still shows 0:59.
  const units = Math.floor(seconds * unit + 1e-6);
  const whole = Math.floor(units / unit);
  const [hours, minutes] = [Math.floor(whole / 3600), Math.floor(whole / 60) % 60];
  const two = (value: number) => String(value).padStart(2, "0");
  const time = hours > 0 ? `${hours}:${two(minutes)}` : String(minutes);
  return `${time}:${two(whole % 60)}${tenths ? `.${units % unit}` : ""}`;
}

/** The times as labels: in tenths of a second when whole seconds would not tell them apart. */
export function labels(times: number[]): string[] {
  const whole = times.map((time) => clock(time));
  return new Set(whole).size === whole.length ? whole : times.map((time) => clock(time, true));
}
