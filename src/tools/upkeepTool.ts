/** What the upkeep tools share: their shape, the ids they take, and how the user is asked. */
import { createHash } from "node:crypto";
import type { Asset } from "../immich/types.js";
import type { PhotoLibrary } from "../library/PhotoLibrary.js";
import { MAX_UPKEEP_PHOTOS } from "../library/changes.js";
import { wallClock } from "../library/dates.js";
import type { ToolDef } from "../mcp/tools.js";

/** A tool that changes the library. Offered only where the key holds the permission it needs. */
export interface UpkeepTool extends ToolDef<PhotoLibrary> {
  /** The Immich permission its calls need. */
  permission: string;
}

/** For a change that adds or can be undone here, and that does nothing when made twice. */
export const SAFE_CHANGE: UpkeepTool["annotations"] = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};

/** For a change that takes something away. It goes through `confirmDestructive`. */
export const REMOVAL: UpkeepTool["annotations"] = { ...SAFE_CHANGE, destructiveHint: true };

export const PHOTO_IDS = (description: string) =>
  ({
    type: "array",
    items: {
      type: "string",
      pattern: "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$",
    },
    minItems: 1,
    maxItems: MAX_UPKEEP_PHOTOS,
    description: `${description} Up to ${MAX_UPKEEP_PHOTOS}, as returned by the searches.`,
  }) as const;

/**
 * What a yes is a yes to: this question, about these photos. They are looked up again when the
 * answer arrives, so the user is asked again if one was moved, or a count changed, meanwhile.
 */
export const answerKey = (change: string, question: string, ids: string[]) =>
  `${change}-${createHash("sha256")
    .update([question, ...ids].join("\n"))
    .digest("hex")
    .slice(0, 16)}`;

export const plural = (count: number, one: string, several = `${one}s`) =>
  `${count} ${count === 1 ? one : several}`;

/**
 * How many photos and videos, and from when: "2 photos and 1 video (taken 2026-12-25)". The user
 * is told counts and dates, never text from the library, which could be written to mislead.
 */
export function countedAndDated(photos: Asset[]): string {
  // One photo is told from the others of its day by its time.
  const shown = photos.length === 1 ? 16 : 10;
  const times = photos
    .map((photo) => wallClock(photo.localDateTime).slice(0, shown).replace("T", " "))
    .sort();
  const [first, last] = [times[0], times[times.length - 1]];
  const taken = first === last ? `taken ${first}` : `taken from ${first} to ${last}`;
  const videos = photos.filter((photo) => photo.type === "VIDEO").length;
  const images = photos.length - videos;
  const counted = [images > 0 && plural(images, "photo"), videos > 0 && plural(videos, "video")];
  return `${counted.filter(Boolean).join(" and ")} (${taken})`;
}
