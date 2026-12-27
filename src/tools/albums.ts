import type { Album } from "../immich/types.js";
import { type AlbumChoice, type AlbumPlan, othersIn } from "../library/albums.js";
import { idsOf } from "../library/changes.js";
import { isBlank, plainName } from "../library/text.js";
import { confirmDestructive, structured, toolError } from "../mcp/tools.js";
import {
  emptiedAlbumResultSchema,
  filledAlbumResultSchema,
  renamedAlbumResultSchema,
} from "./schemas.js";
import {
  PHOTO_IDS,
  REMOVAL,
  SAFE_CHANGE,
  type UpkeepTool,
  answerKey,
  countedAndDated,
  plural,
} from "./upkeepTool.js";

const ALBUM = {
  type: "string",
  minLength: 1,
  description: "The album's whole name, or its id from list_albums.",
} as const;

/** The longest name given here, and as much of one as a question shows. */
const MAX_NAME = 100;

const NEW_NAME = (description: string) =>
  ({ type: "string", minLength: 1, maxLength: MAX_NAME, description }) as const;

/** The upkeep tools for albums. An album only points at photos, so the library keeps them all. */
export const ALBUM_TOOLS: ReadonlyArray<UpkeepTool> = [
  {
    name: "create_album",
    title: "Create Album",
    permission: "album.create",
    description:
      "Make an album, with photos and videos in it from the start when ids are given. Nobody else " +
      "sees it until the user shares it in Immich. For an album that exists, or for more photos " +
      "than one call takes, use add_photos_to_album.",
    annotations: SAFE_CHANGE,
    inputSchema: {
      type: "object",
      properties: {
        name: NEW_NAME("A name that no album has yet."),
        ids: PHOTO_IDS("Ids of the photos and videos to put in it."),
      },
      required: ["name"],
      additionalProperties: false,
    },
    outputSchema: filledAlbumResultSchema,
    handler: async ({ name, ids = [] }: { name: string; ids?: string[] }, library, ctx) => {
      try {
        return structured(await library.createAlbum(name, ids, ctx.mcpReq.signal));
      } catch (err) {
        return toolError(err);
      }
    },
  },
  {
    name: "add_photos_to_album",
    title: "Add Photos to Album",
    permission: "albumAsset.create",
    description:
      "Put photos and videos in an album that exists. They stay in the library and in their other " +
      "albums. Pass every id in one call: when other people can see the album, the user is asked " +
      "first, once for the whole batch.",
    annotations: SAFE_CHANGE,
    inputSchema: {
      type: "object",
      properties: { album: ALBUM, ids: PHOTO_IDS("Ids of the photos and videos to put in it.") },
      required: ["album", "ids"],
      additionalProperties: false,
    },
    outputSchema: filledAlbumResultSchema,
    handler: async ({ album, ids }: { album: string; ids: string[] }, library, ctx) => {
      try {
        const plan = await library.planAddToAlbum(album, ids);
        if (plan.photos.length > 0 && plan.album.shared) {
          const question = additionQuestion(plan);
          const key = answerKey("add", question, [plan.album.id, ...idsOf(plan.photos)]);
          const title = plan.photos.length === 1 ? "Add it?" : "Add them?";
          const gate = confirmDestructive(ctx, key, question, { title });
          if (gate.status === "interrupt") return gate.result;
        }
        return structured(await library.addToAlbum(plan, ctx.mcpReq.signal));
      } catch (err) {
        return toolError(err);
      }
    },
  },
  {
    name: "remove_photos_from_album",
    title: "Remove Photos from Album",
    permission: "albumAsset.delete",
    description:
      "Take photos and videos out of an album. They stay in the library (to delete them, use " +
      "trash_photos), but lose the comments and likes they got in a shared album. Pass every id in " +
      "one call: the user is asked once for the whole batch.",
    annotations: REMOVAL,
    inputSchema: {
      type: "object",
      properties: { album: ALBUM, ids: PHOTO_IDS("Ids of the photos and videos to take out.") },
      required: ["album", "ids"],
      additionalProperties: false,
    },
    outputSchema: emptiedAlbumResultSchema,
    handler: async ({ album, ids }: { album: string; ids: string[] }, library, ctx) => {
      try {
        const plan = await library.planRemoveFromAlbum(album, ids);
        if (plan.photos.length > 0) {
          const question = removalQuestion(plan);
          const key = answerKey("remove", question, [plan.album.id, ...idsOf(plan.photos)]);
          const title = plan.photos.length === 1 ? "Take it out?" : "Take them out?";
          const gate = confirmDestructive(ctx, key, question, { title });
          if (gate.status === "interrupt") return gate.result;
        }
        return structured(await library.removeFromAlbum(plan, ctx.mcpReq.signal));
      } catch (err) {
        return toolError(err);
      }
    },
  },
  {
    name: "rename_album",
    title: "Rename Album",
    permission: "album.update",
    description:
      "Give an album another name. When other people can see the album, the user is asked first.",
    annotations: SAFE_CHANGE,
    inputSchema: {
      type: "object",
      properties: { album: ALBUM, name: NEW_NAME("A name that no other album has.") },
      required: ["album", "name"],
      additionalProperties: false,
    },
    outputSchema: renamedAlbumResultSchema,
    handler: async ({ album, name }: { album: string; name: string }, library, ctx) => {
      try {
        const plan = await library.planRenameAlbum(album, name);
        if (plan.name !== plan.album.albumName && plan.album.shared) {
          const question = renamingQuestion(plan);
          const key = answerKey("rename", question, [plan.album.id]);
          const gate = confirmDestructive(ctx, key, question, { title: "Rename it?" });
          if (gate.status === "interrupt") return gate.result;
        }
        return structured(await library.renameAlbum(plan, ctx.mcpReq.signal));
      } catch (err) {
        return toolError(err);
      }
    },
  },
];

export const additionQuestion = (plan: AlbumPlan): string =>
  sentences(
    `Add ${countedAndDated(plan.photos)} to ${named(plan)}?`,
    plan.borrowed > 0 && `${notYours(plan)}.`,
    seenBy(plan.album),
    hasMembers(plan.album) &&
      `Immich will notify ${plan.album.hasSharedLink ? "its members" : "them"}.`,
  );

export const removalQuestion = (plan: AlbumPlan): string => {
  const [they, them] = plan.photos.length === 1 ? ["It stays", "it"] : ["They stay", "them"];
  const lost = `, but any comments and likes on ${them} in this album will be deleted`;
  return sentences(
    `Take ${countedAndDated(plan.photos)} out of ${named(plan)}?`,
    `${they} in the library${hasMembers(plan.album) ? lost : ""}.`,
    plan.borrowed > 0 &&
      `${notYours(plan)}, and you may not be able to put ${plan.borrowed === 1 ? "it" : "them"} back.`,
    seenBy(plan.album),
  );
};

export const renamingQuestion = (plan: AlbumChoice & { name: string }): string =>
  sentences(`Rename ${named(plan)} to ${quoted(plan.name)}?`, seenBy(plan.album));

const sentences = (...parts: Array<string | false>) => parts.filter(Boolean).join(" ");

function notYours({ photos, borrowed }: AlbumPlan): string {
  if (photos.length === 1) return "It is not yours";
  if (photos.length === borrowed) return "None of them are yours";
  return `${borrowed} of them ${borrowed === 1 ? "is" : "are"} not yours`;
}

/** Whether people have the album, not only a link to it. They can comment, and hear of new photos. */
const hasMembers = (album: Album) => othersIn(album) > 0 || (album.shared && !album.hasSharedLink);

/** Who can see the album besides the user. Nothing for one that is only theirs. */
function seenBy(album: Album): string | false {
  if (!album.shared) return false;
  const others = othersIn(album);
  const who = sentences(
    others > 0 && plural(others, "other person", "other people"),
    others > 0 && album.hasSharedLink === true && "and",
    album.hasSharedLink === true && `${others > 0 ? "anyone" : "Anyone"} with its link`,
  );
  return `${who || "Other people"} can see this album.`;
}

/** The album by its name, and by what is in it where the name does not tell which one it is. */
function named({ album, unclear }: AlbumChoice): string {
  const name = isBlank(album.albumName)
    ? "the album without a name"
    : `the album ${quoted(album.albumName)}`;
  if (!unclear) return name;
  const days = new Set([album.startDate, album.endDate].map((date) => date?.slice(0, 10)));
  const dates = [...days].filter(Boolean).join(" to ");
  return `${name} (${plural(album.assetCount, "photo")}${dates && `, ${dates}`})`;
}

/**
 * An album's name, the one text from the library a question holds, since the user must know which
 * album it is about. Whoever shares an album chose its name, so only a short stretch of it is
 * shown, on one line, without what could pass for the end of the quotation.
 */
function quoted(name: string): string {
  const letters = [...plainName(name).replace(/["“”„‟″＂❝❞״]/g, "'")];
  return `"${letters.slice(0, MAX_NAME).join("")}${letters.length > MAX_NAME ? "…" : ""}"`;
}
