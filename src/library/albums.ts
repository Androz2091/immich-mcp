import { ImmichMcpError, InputError, NotFoundError, toImmichError } from "../errors.js";
import type { ImmichClient } from "../immich/client.js";
import type { Album, AlbumAssetResult, Asset } from "../immich/types.js";
import {
  type Changed,
  IN_TRASH,
  NOT_FOUND,
  type Skipped,
  findPhotos,
  idsOf,
  outcomeUnknown,
  skip,
  split,
} from "./changes.js";
import { fold, isBlank, plainName, sameName } from "./text.js";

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

/** After a lost answer: the same call would fail on a name that is taken by now, or gone. */
const LOOK_FIRST = "call list_albums to find out before trying again";

/** The photos a change to an album would reach. */
export interface AlbumPhotos {
  photos: Asset[];
  skipped: Skipped[];
}
/** The album a change is for. */
export interface AlbumChoice {
  album: Album;
  /** Its name does not tell which one it is: another album has the same, or it has none. */
  unclear: boolean;
}
export interface AlbumPlan extends AlbumChoice, AlbumPhotos {
  /** How many of the photos are someone else's. */
  borrowed: number;
}

/** How many other people have the album. Immich lists everyone who does, its owner included. */
export const othersIn = ({ albumUsers }: Album) => Math.max(0, (albumUsers?.length ?? 1) - 1);

/**
 * The album a change is for, by its whole name or its id. A search settles for a name that is
 * close; a change must not, or it would be made to an album nobody named. `newName` is the one it
 * would get: when that is there and the old one is not, the change was probably made already.
 */
export function albumToChange(albums: Album[], ref: string, newName?: string): AlbumChoice {
  const value = plainName(ref);
  if (!value) throw new InputError("An album name cannot be empty.");
  const byId = albums.find((album) => album.id === value.toLowerCase());
  const named = byId ? [byId] : albums.filter((album) => sameName(album.albumName, value));
  if (named.length === 1) {
    const [album] = named;
    const twin = albums.some(
      ({ id, albumName }) => id !== album.id && sameName(albumName, album.albumName),
    );
    return { album, unclear: twin || isBlank(album.albumName) };
  }
  if (named.length > 1) {
    throw new InputError(
      `${named.length} albums are named "${named[0].albumName}". Pass the album id from list_albums.`,
    );
  }
  throw new NotFoundError(
    `No album is named exactly "${value}". ${whatElse(albums, value, newName)}`,
  );
}

function whatElse(albums: Album[], name: string, newName?: string): string {
  const renamed = newName && albums.find(({ albumName }) => sameName(albumName, newName));
  if (renamed) return `One is named "${renamed.albumName}": it may have been renamed already.`;
  const part = fold(name);
  const close = albums.filter(({ albumName }) => part && fold(albumName).includes(part));
  if (close.length === 0) return "Call list_albums to see them.";
  const names = close.slice(0, 10).map(({ albumName }) => albumName);
  return `Close matches: ${names.join(", ")}.`;
}

/**
 * A name for a new album, or for one that is `renamed`. Not one that another album has: every tool
 * takes albums by name, and a create that is tried again must not make a second one.
 */
export function freeName(albums: Album[], name: string, renamed?: Album): string {
  const value = plainName(name);
  if (isBlank(value)) throw new InputError("An album name cannot be empty.");
  const taken = albums.find(
    ({ id, albumName }) => id !== renamed?.id && sameName(albumName, value),
  );
  if (taken) {
    const { albumName, assetCount } = taken;
    throw new InputError(
      `There already is an album named "${albumName}", with ${assetCount} photos. Use it, or choose another name.`,
    );
  }
  return value;
}

/**
 * The id of the user whose key this is, which Immich does not tell a key. It lists the owner of an
 * album first, and in someone else's album the user second.
 */
export async function userOf(
  client: ImmichClient,
  albums: Album[],
  album: Album,
): Promise<string | undefined> {
  const alone = albums.find(({ albumUsers }) => albumUsers?.length === 1);
  const own = alone ?? (await client.listOwnAlbums())[0];
  return own ? own.albumUsers?.[0]?.user.id : album.albumUsers?.[1]?.user.id;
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
  // What is in one of the user's albums can go in another too, whoever put it there.
  const others =
    elsewhere.length > 0 && albums.length > 0
      ? await findPhotos(client, elsewhere, idsOf(albums))
      : { photos: [], missing: elsewhere };
  const outside = found.photos.filter(({ id }) => !already.has(id));
  // Immich takes a photo that is in the trash, and shows it in the album only once it is restored.
  const [trashed, usable] = split([...outside, ...others.photos, ...inside.photos], isTrashed);
  const [there, photos] = split(usable, ({ id }) => already.has(id));
  return {
    photos,
    skipped: [
      ...skip(NOT_FOUND, others.missing),
      ...skip(IN_TRASH, idsOf(trashed)),
      ...skip(ALREADY_IN, idsOf(there)),
    ],
  };
}

/**
 * Looks up what would leave an album, whoever put it there, changing nothing. Not what is in the
 * trash: the album does not show it, and it would not be back in it once restored.
 */
export async function planRemoval(
  client: ImmichClient,
  album: Album,
  ids: string[],
): Promise<AlbumPhotos> {
  const inside = await findPhotos(client, ids, [album.id]);
  const [trashed, photos] = split(inside.photos, isTrashed);
  return {
    photos,
    skipped: [...skip(NOT_IN, inside.missing), ...skip(IN_TRASH, idsOf(trashed))],
  };
}

const isTrashed = (photo: Asset) => photo.isTrashed === true;

/** Makes an album and puts the photos in it, in one step: a lost answer never means half of it. */
export async function createAlbum(
  client: ImmichClient,
  name: string,
  { photos, skipped }: AlbumPhotos,
  signal?: AbortSignal,
): Promise<Changed & { album: Album }> {
  const album = await send(signal, () => client.createAlbum(name, idsOf(photos)), LOOK_FIRST);
  const dropped = photos.length - album.assetCount;
  if (dropped <= 0) return { album, changed: photos.length, skipped };
  // Immich leaves out, without a word, what may be seen but not shared: a partner's archive.
  const which = await findPhotos(client, idsOf(photos), [album.id]).then(
    ({ missing }) => skip(NOT_SHAREABLE, missing),
    () => [
      {
        reason: `Immich left out ${dropped}, and it could not be looked up which: call add_photos_to_album with the same ids to find out.`,
        ids: [],
      },
    ],
  );
  return { album, changed: album.assetCount, skipped: [...skipped, ...which] };
}

export const renameAlbum = (
  client: ImmichClient,
  album: Album,
  name: string,
  signal?: AbortSignal,
): Promise<Album> => send(signal, () => client.renameAlbum(album.id, name), LOOK_FIRST);

export const addToAlbum = (
  client: ImmichClient,
  plan: AlbumPlan,
  signal?: AbortSignal,
): Promise<Changed> => changePhotos(plan, signal, (id, ids) => client.addToAlbum(id, ids));

export const removeFromAlbum = (
  client: ImmichClient,
  plan: AlbumPlan,
  signal?: AbortSignal,
): Promise<Changed> => changePhotos(plan, signal, (id, ids) => client.removeFromAlbum(id, ids));

/** Immich answers for each photo on its own, so one it refuses does not hold back the others. */
async function changePhotos(
  { album, photos, skipped }: AlbumPlan,
  signal: AbortSignal | undefined,
  change: (albumId: string, ids: string[]) => Promise<AlbumAssetResult[]>,
): Promise<Changed> {
  if (photos.length === 0) return { changed: 0, skipped };
  const results = await send(signal, () => change(album.id, idsOf(photos)));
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

/** Sends a change to Immich, unless the caller gave up on it: nobody would learn it was made. */
async function send<T>(
  signal: AbortSignal | undefined,
  change: () => Promise<T>,
  ifUnknown?: string,
): Promise<T> {
  if (signal?.aborted) {
    throw new ImmichMcpError("CANCELLED", "The call was cancelled. Nothing was changed.");
  }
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
    throw outcomeUnknown(toImmichError(err), ifUnknown);
  }
}
