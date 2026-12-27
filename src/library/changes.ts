/** What every change to photos shares: finding them by id, and saying what was left alone and why. */
import { ImmichMcpError } from "../errors.js";
import type { ImmichClient } from "../immich/client.js";
import type { Asset } from "../immich/types.js";

/** Most photos one call changes. The user is asked once per call, so a whole tidy-up should fit. */
export const MAX_UPKEEP_PHOTOS = 500;

/**
 * Photos asked for in one lookup. Each is a branch of Immich's query, which nests one level
 * deeper per branch, so a few hundred go in several requests.
 */
const LOOKUP_SIZE = 100;

/** The only kind of id Immich makes (UUID version 4). It refuses a lookup that has another. */
const IMMICH_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Photos that were left as they were, and why. */
export interface Skipped {
  reason: string;
  ids: string[];
}

/** What a change did: how many photos it reached, and which it did not. */
export interface Changed {
  changed: number;
  skipped: Skipped[];
}

export const NOT_FOUND = "Not found: no such photo, or not one this key can see.";
export const IN_TRASH = "In the trash: restore it first.";

export const skip = (reason: string, ids: string[]): Skipped[] =>
  ids.length > 0 ? [{ reason, ids }] : [];

export const idsOf = (items: Array<{ id: string }>) => items.map(({ id }) => id);

export function split<T>(items: T[], test: (item: T) => boolean): [T[], T[]] {
  return [items.filter(test), items.filter((item) => !test(item))];
}

/**
 * The photos behind these ids, in the trash or not, and the ids that led to none.
 *
 * Without `albumIds` these are the user's own photos and those partners share. With them, what is
 * in any of those albums, whoever put it there: Immich finds other people's photos no other way.
 */
export async function findPhotos(
  client: ImmichClient,
  ids: string[],
  albumIds?: string[],
): Promise<{ photos: Asset[]; missing: string[] }> {
  const wanted = [...new Set(ids.map((id) => id.toLowerCase()))];
  const possible = wanted.filter((id) => IMMICH_ID.test(id));
  const found = new Map<string, Asset>();
  for (let i = 0; i < possible.length; i += LOOKUP_SIZE) {
    const batch = possible.slice(i, i + LOOKUP_SIZE);
    const { assets } = await client.metadataSearch({
      size: batch.length,
      filter: {
        // What the searches can show. Not the hidden video half of a Live Photo, nor locked photos.
        visibility: { in: ["timeline", "archive"] },
        ...(albumIds ? { albumIds: { any: albumIds } } : {}),
        or: batch.map((id) => ({ id: { eq: id } })),
      },
    });
    for (const asset of assets.items) found.set(asset.id, asset);
  }
  return {
    // Only what was asked for, whatever Immich answers.
    photos: wanted.flatMap((id) => found.get(id) ?? []),
    missing: wanted.filter((id) => !found.has(id)),
  };
}

const SAME_CALL_AGAIN = "make the same call again to find out, nothing is done twice";

/** No answer to a change is not a refusal: Immich may have made it, or still be making it. */
export const outcomeUnknown = (failure: ImmichMcpError, next = SAME_CALL_AGAIN) =>
  failure.retryable
    ? new ImmichMcpError(
        failure.code,
        `${failure.message} The change may have gone through all the same: ${next}.`,
        true,
      )
    : failure;
