import { ImmichMcpError, InputError, NotFoundError, toImmichError } from "../errors.js";
import type { ImmichClient } from "../immich/client.js";
import type { Album, AlbumAssetResult, Asset } from "../immich/types.js";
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
import { fold } from "./text.js";

const ALREADY_IN = "Already in this album.";
const NOT_IN = "Not in this album.";
const NOT_SHAREABLE =
  "Immich refused: someone else's photo that you may not put in albums, or it was deleted meanwhile.";

/** Immich's reasons for leaving one photo out of a change to an album. */
const REFUSALS: Record<string, string> = {
  duplicate: ALREADY_IN,
  not_found: NOT_IN,
  no_permission: NOT_SHAREABLE,
};

/** The photos a change to an album would reach. */
export interface AlbumPhotos {
  photos: Asset[];
  /** Those of them that are someone else's, which the user only sees through a shared album. */
  borrowed: string[];
  skipped: Skipped[];
}
export interface AlbumPlan extends AlbumPhotos {
  album: Album;
}

/** How many other people have the album. Immich lists everyone who does, its owner included. */
export const othersIn = ({ albumUsers }: Album) => Math.max(0, (albumUsers?.length ?? 1) - 1);

/**
 * The album a change is for, by its whole name or its id. A search settles for a name that is
 * close; a change must not, or it would be made to an album nobody named.
 */
export function albumToChange(albums: Album[], ref: string): Album {
  const value = ref.trim();
  if (!value) throw new InputError("An album name cannot be empty.");
  const wanted = fold(value);
  const byId = albums.find((album) => album.id === value.toLowerCase());
  const named = byId ? [byId] : albums.filter((album) => fold(album.albumName) === wanted);
  if (named.length === 1) return named[0];
  if (named.length > 1) {
    throw new InputError(
      `${named.length} albums are named "${named[0].albumName}". Pass the album id from list_albums.`,
    );
  }
  const close = albums.filter((album) => fold(album.albumName).includes(wanted)).slice(0, 10);
  const hint =
    close.length > 0
      ? `Close matches: ${close.map((album) => album.albumName).join(", ")}.`
      : "Call list_albums to see them.";
  throw new NotFoundError(`No album is named exactly "${value}". ${hint}`);
}

/**
 * A name for a new or renamed album, on one line. Not one that another album has: every tool takes
 * albums by name, and a create that is tried again after a lost answer must not make a second one.
 */
export function freeName(albums: Album[], name: string): string {
  const value = name.trim().replace(/\s+/g, " ");
  if (!value) throw new InputError("An album name cannot be empty.");
  const taken = albums.find((album) => fold(album.albumName) === fold(value));
  if (taken) {
    const { albumName, assetCount } = taken;
    throw new InputError(
      `There already is an album named "${albumName}", with ${assetCount} photos. Use it, or choose another name.`,
    );
  }
  return value;
}

/** Looks up what would go in an album, or in a new one, changing nothing. */
export async function planAddition(
  client: ImmichClient,
  albums: Album[],
  ids: string[],
  album?: Album,
): Promise<AlbumPhotos> {
  const [found, inside] = await Promise.all([
    findPhotos(client, ids),
    album ? findPhotos(client, ids, [album.id]) : { photos: [], missing: ids },
  ]);
  const already = new Set(idsOf(inside.photos));
  const elsewhere = found.missing.filter((id) => !already.has(id));
  // What other people put in albums they share with the user can go in another album too.
  const shared = albums.filter((entry) => othersIn(entry) > 0).map((entry) => entry.id);
  const others =
    elsewhere.length > 0 && shared.length > 0
      ? await findPhotos(client, elsewhere, shared)
      : { photos: [], missing: elsewhere };
  const outside = found.photos.filter(({ id }) => !already.has(id));
  // Immich takes a photo that is in the trash, and shows it in the album only once it is restored.
  const [trashed, usable] = split(
    [...outside, ...others.photos, ...inside.photos],
    (photo) => photo.isTrashed === true,
  );
  const [there, photos] = split(usable, ({ id }) => already.has(id));
  return {
    photos,
    borrowed: idsOf(others.photos).filter((id) => photos.some((photo) => photo.id === id)),
    skipped: [
      ...skip(NOT_FOUND, others.missing),
      ...skip("In the trash: restore it first.", idsOf(trashed)),
      ...skip(ALREADY_IN, idsOf(there)),
    ],
  };
}

/** Looks up what would leave an album, whoever put it there, changing nothing. */
export async function planRemoval(
  client: ImmichClient,
  album: Album,
  ids: string[],
): Promise<AlbumPhotos> {
  const [inside, own] = await Promise.all([
    findPhotos(client, ids, [album.id]),
    findPhotos(client, ids),
  ]);
  return {
    photos: inside.photos,
    borrowed: idsOf(inside.photos).filter((id) => own.missing.includes(id)),
    skipped: skip(NOT_IN, inside.missing),
  };
}

/** Makes an album and puts the photos in it, in one step: a lost answer never means half of it. */
export async function createAlbum(
  client: ImmichClient,
  name: string,
  { photos, skipped }: AlbumPhotos,
): Promise<Changed & { album: Album }> {
  const album = await changeAlbum(() => client.createAlbum(name, idsOf(photos)));
  if (album.assetCount >= photos.length) return { album, changed: photos.length, skipped };
  // Immich leaves out, without a word, what may be seen but not shared: a partner's archive.
  const left = await findPhotos(client, idsOf(photos), [album.id]).then(
    ({ missing }) => missing,
    () => [],
  );
  return {
    album,
    changed: album.assetCount,
    skipped: [...skipped, ...skip(NOT_SHAREABLE, left)],
  };
}

export const renameAlbum = (client: ImmichClient, album: Album, name: string): Promise<Album> =>
  changeAlbum(() => client.renameAlbum(album.id, name));

export const addToAlbum = (client: ImmichClient, plan: AlbumPlan): Promise<Changed> =>
  changePhotos(plan, (id, ids) => client.addToAlbum(id, ids));

export const removeFromAlbum = (client: ImmichClient, plan: AlbumPlan): Promise<Changed> =>
  changePhotos(plan, (id, ids) => client.removeFromAlbum(id, ids));

/** Immich answers for each photo on its own, so one it refuses does not hold back the others. */
async function changePhotos(
  { album, photos, skipped }: AlbumPlan,
  change: (albumId: string, ids: string[]) => Promise<AlbumAssetResult[]>,
): Promise<Changed> {
  if (photos.length === 0) return { changed: 0, skipped };
  const results = await changeAlbum(() => change(album.id, idsOf(photos)));
  const refused = results.filter((result) => !result.success);
  const reasons = [...new Set(refused.map(({ error }) => error ?? "unknown"))];
  return {
    changed: results.length - refused.length,
    skipped: [
      ...skipped,
      ...reasons.flatMap((reason) =>
        skip(
          REFUSALS[reason] ?? `Immich refused: ${reason}.`,
          refused.filter(({ error }) => (error ?? "unknown") === reason).map(({ id }) => id),
        ),
      ),
    ],
  };
}

async function changeAlbum<T>(change: () => Promise<T>): Promise<T> {
  try {
    return await change();
  } catch (err) {
    // Immich says the same of an album that is gone and of one the user may only look at.
    if (err instanceof NotFoundError) {
      throw new ImmichMcpError(
        "FORBIDDEN",
        "Immich refused: this album is shared with the user to look at, not to change, or it was deleted meanwhile. Nothing was changed.",
      );
    }
    throw outcomeUnknown(toImmichError(err));
  }
}
