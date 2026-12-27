import { ImmichMcpError, NotFoundError, toImmichError } from "../errors.js";
import type { ImmichClient } from "../immich/client.js";
import type { Asset } from "../immich/types.js";
import {
  type Changed,
  NOT_FOUND,
  type Skipped,
  findPhotos,
  idsOf,
  outcomeUnknown,
  skip,
  split,
} from "./changes.js";

const NOT_YOURS = "Immich refused: someone else's photo, or it was deleted meanwhile.";

/** What trashing a set of photos would do. */
export interface TrashPlan {
  photos: Asset[];
  skipped: Skipped[];
  /** Days Immich keeps trashed photos before deleting them for good. */
  keptDays: number;
}

/**
 * Looks up what would be trashed, changing nothing. Fails when Immich would not keep the photos:
 * then "move to the trash" means deleting them for good.
 */
export async function planTrash(client: ImmichClient, ids: string[]): Promise<TrashPlan> {
  const [policy, found] = await Promise.all([client.trashPolicy(), findPhotos(client, ids)]);
  if (!policy.enabled || policy.days < 1) {
    throw new ImmichMcpError(
      "FORBIDDEN",
      "Immich's trash is off on this server, so it would delete these photos for good. Nothing " +
        "was changed. An Immich admin can turn the trash on (Administration, Settings, Trash).",
    );
  }
  // Trashing a photo again would restart its days, and hide that it was already there.
  const [photos, already] = split(found.photos, (photo) => !photo.isTrashed);
  return {
    photos,
    skipped: [...skip(NOT_FOUND, found.missing), ...skip("Already in the trash.", idsOf(already))],
    keptDays: policy.days,
  };
}

export async function trash(client: ImmichClient, plan: TrashPlan): Promise<Changed> {
  const result = await changePerOwner(plan.photos, (ids) => client.trashAssets(ids));
  return { changed: result.changed, skipped: [...plan.skipped, ...result.skipped] };
}

export async function restore(client: ImmichClient, ids: string[]): Promise<Changed> {
  const found = await findPhotos(client, ids);
  // Immich counts every id it is sent as restored, so only those that are in the trash are sent.
  const [trashed, others] = split(found.photos, (photo) => photo.isTrashed === true);
  const result = await changePerOwner(trashed, (batch) => client.restoreAssets(batch));
  return {
    changed: result.changed,
    skipped: [
      ...skip(NOT_FOUND, found.missing),
      ...skip("Not in the trash.", idsOf(others)),
      ...result.skipped,
    ],
  };
}

/**
 * Sends a change in one request per owner. Searches also find the photos partners share, which
 * only their owner may change, and Immich refuses a whole request over one of them. The key does
 * not say who it belongs to without yet another permission, so Immich is left to refuse.
 */
async function changePerOwner(
  photos: Asset[],
  change: (ids: string[]) => Promise<void>,
): Promise<Changed> {
  const byOwner = new Map<string | undefined, Asset[]>();
  for (const photo of photos) {
    const theirs = byOwner.get(photo.ownerId);
    if (theirs) theirs.push(photo);
    else byOwner.set(photo.ownerId, [photo]);
  }
  let changed = 0;
  let failure: ImmichMcpError | undefined;
  const skipped: Skipped[] = [];
  for (const theirs of byOwner.values()) {
    try {
      await change(idsOf(theirs));
      changed += theirs.length;
    } catch (err) {
      if (err instanceof NotFoundError) {
        skipped.push(...skip(NOT_YOURS, idsOf(theirs)));
        continue;
      }
      failure = outcomeUnknown(toImmichError(err));
      skipped.push(...skip(`Failed: ${failure.message}`, idsOf(theirs)));
    }
  }
  // With nothing changed, a failure is the whole answer. Otherwise it must not hide what was.
  if (failure && changed === 0) throw failure;
  return { changed, skipped };
}
