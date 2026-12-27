/** The upkeep tools for albums: what each one does, when the user is asked, and what is left alone. */
import { describe, expect, it, vi } from "vitest";
import type { Album } from "../immich/types.js";
import { MAX_UPKEEP_PHOTOS } from "../library/changes.js";
import { dispatchTool } from "../mcp/tools.js";
import {
  ALBUM_TOOLS,
  additionQuestion,
  removalQuestion,
  renamingQuestion,
} from "../tools/albums.js";
import { upkeepToolsFor } from "../tools/upkeep.js";
import { BASE, CREATED_PERMISSIONS, type FakeImmich, IDS, asset } from "./fakeImmich.js";
import { type Answer, type Era, YES, addPhotos, call, connect, setup } from "./upkeepClient.js";

const NO: Answer = { action: "decline" };
const TRIP = "Beach Trip 2024";
const link = (id: string, name: string) => ({ id, name, url: `${BASE}/albums/${id}` });

/** Puts an album in Immich, with these photos in it, for so many people. */
function addAlbum(fake: FakeImmich, albumName: string, ids: string[] = [], people = 1): Album {
  const album: Album = {
    id: `77777777-7777-4777-8777-${String(fake.albums.length).padStart(12, "0")}`,
    albumName,
    assetCount: ids.length,
    shared: people > 1,
    albumUsers: Array.from({ length: people }, (_, i) => ({ role: i === 0 ? "owner" : "editor" })),
    hasSharedLink: false,
  };
  fake.albums.push(album);
  fake.inAlbum.set(album.id, new Set(ids));
  return album;
}

/** Everything sent to Immich that is not a read. */
const changes = (fake: FakeImmich) =>
  fake.calls
    .filter(({ method, path }) => method !== "GET" && !path.startsWith("/api/search/"))
    .map(({ method, path, body }) => [method, path, body]);

describe.each<Era>(["legacy", "modern"])("albums (%s era)", (era) => {
  it("makes an album with a whole batch in it, in one request and without a question", async () => {
    const { client, fake, asked } = await connect(era);
    const ids = addPhotos(fake, 195);
    const { data } = await call(client, "create_album", { name: "  Winter   2026 ", ids });
    const made = fake.albums.at(-1) as Album;
    expect(data).toEqual({ album: link(made.id, "Winter 2026"), added: 195 });
    expect(changes(fake)).toEqual([
      ["POST", "/api/albums", { albumName: "Winter 2026", assetIds: ids }],
    ]);
    expect(asked).toHaveLength(0);
  });

  it("makes an empty album", async () => {
    const { client, fake } = await connect(era);
    const { data } = await call(client, "create_album", { name: "Later" });
    expect(data).toEqual({ album: link(fake.albums.at(-1)?.id as string, "Later"), added: 0 });
  });

  it("fills an album only the user sees without a question", async () => {
    const { client, fake, asked } = await connect(era);
    const ids = addPhotos(fake, 3);
    const { data } = await call(client, "add_photos_to_album", { album: "beach trip 2024", ids });
    expect(data).toEqual({ album: link(IDS.trip, TRIP), added: 3 });
    expect(changes(fake)).toEqual([["PUT", `/api/albums/${IDS.trip}/assets`, { ids }]]);
    expect(asked).toHaveLength(0);
  });

  it("asks once before adding to an album other people see", async () => {
    const { client, fake, asked } = await connect(era);
    const ids = addPhotos(fake, 195);
    const album = addAlbum(fake, "Family", [], 3);
    const { data } = await call(client, "add_photos_to_album", { album: "family", ids });
    expect(data).toEqual({ album: link(album.id, "Family"), added: 195 });
    expect(asked.map(({ message }) => message)).toEqual([
      'Add 195 photos (taken 2024-06-15) to the album "Family"? 2 other people can see this album.',
    ]);
    expect(asked[0].requestedSchema.properties).toEqual({
      confirm: { type: "boolean", title: "Add them?" },
    });
  });

  it("asks once before taking photos out, which leaves them in the library", async () => {
    const { client, fake, asked } = await connect(era);
    const ids = addPhotos(fake, 4);
    const album = addAlbum(fake, "Mixed", ids);
    const out = ids.slice(0, 3);
    const { data } = await call(client, "remove_photos_from_album", { album: "Mixed", ids: out });
    expect(data).toEqual({ album: link(album.id, "Mixed"), removed: 3 });
    expect(asked.map(({ message }) => message)).toEqual([
      'Take 3 photos (taken 2024-06-15) out of the album "Mixed"? They stay in the library.',
    ]);
    expect(changes(fake)).toEqual([["DELETE", `/api/albums/${album.id}/assets`, { ids: out }]]);
    expect([...(fake.inAlbum.get(album.id) ?? [])]).toEqual([ids[3]]);
    expect(out.every((id) => fake.photos.has(id) && !fake.photos.get(id)?.isTrashed)).toBe(true);
  });

  it("renames an album, asking only when other people see it", async () => {
    const { client, fake, asked } = await connect(era);
    const { data } = await call(client, "rename_album", { album: TRIP, name: "Été 2024" });
    expect(data).toEqual({ album: link(IDS.trip, "Été 2024"), previousName: TRIP });
    expect(changes(fake)).toEqual([
      ["PATCH", `/api/albums/${IDS.trip}`, { albumName: "Été 2024" }],
    ]);
    expect(asked).toHaveLength(0);

    addAlbum(fake, "Family", [], 2);
    await call(client, "rename_album", { album: "Family", name: "Us" });
    expect(asked.map(({ message }) => message)).toEqual([
      'Rename the album "Family" to "Us"? 1 other person can see this album.',
    ]);
  });

  it("changes nothing when the user says no", async () => {
    const { client, fake } = await connect(era, { answer: NO });
    const ids = addPhotos(fake, 2);
    addAlbum(fake, "Family", [ids[0]], 2);
    for (const [name, args] of [
      ["add_photos_to_album", { album: "Family", ids: [ids[1]] }],
      ["remove_photos_from_album", { album: "Family", ids: [ids[0]] }],
      ["rename_album", { album: "Family", name: "Us" }],
    ] as const) {
      const { error } = await call(client, name, args);
      expect(error, name).toMatchObject({ error: "CONFIRMATION_DECLINED", retryable: false });
    }
    expect(changes(fake)).toEqual([]);
  });

  it("asks again when someone joined the album, or a photo left it, meanwhile", async () => {
    const { client, fake, asked } = await connect(era, {
      answer: (_immich, nth) => {
        if (nth === 1) family.albumUsers?.push({ role: "viewer" });
        if (nth === 3) fake.inAlbum.get(family.id)?.delete(ids[0]);
        return nth % 2 === 1 ? YES : NO;
      },
    });
    const ids = addPhotos(fake, 4);
    const family = addAlbum(fake, "Family", ids.slice(0, 2), 2);
    await call(client, "add_photos_to_album", { album: "Family", ids: ids.slice(2) });
    await call(client, "remove_photos_from_album", { album: "Family", ids: ids.slice(0, 2) });
    expect(asked.map(({ message }) => message.match(/^\w+ \d+ photos?|\d+ other \w+/g))).toEqual([
      ["Add 2 photos", "1 other person"],
      ["Add 2 photos", "2 other people"],
      ["Take 2 photos", "2 other people"],
      ["Take 1 photo", "2 other people"],
    ]);
    expect(changes(fake)).toEqual([]);
  });

  it("without questions, still fills and names what only the user sees", async () => {
    const { client, fake } = await connect(era, { elicits: false });
    const ids = addPhotos(fake, 2);
    addAlbum(fake, "Family", [ids[0]], 2);
    expect((await call(client, "create_album", { name: "Mine", ids })).data.added).toBe(2);
    expect((await call(client, "add_photos_to_album", { album: TRIP, ids })).data.added).toBe(2);
    expect((await call(client, "rename_album", { album: TRIP, name: "Trip" })).isError).toBe(false);
    for (const [name, args] of [
      ["add_photos_to_album", { album: "Family", ids }],
      ["remove_photos_from_album", { album: "Mine", ids }],
      ["rename_album", { album: "Family", name: "Us" }],
    ] as const) {
      expect((await call(client, name, args)).error.error, name).toBe("CONFIRMATION_UNSUPPORTED");
    }
  });

  it("takes 1 to 500 ids, only ids, and a name that is not empty", async () => {
    const { client, fake } = await connect(era);
    const tooMany = Array(MAX_UPKEEP_PHOTOS + 1).fill(IDS.beach);
    for (const [name, args] of [
      ["create_album", { ids: [IDS.beach] }],
      ["create_album", { name: "" }],
      ["create_album", { name: "New", ids: tooMany }],
      ["create_album", { name: "x".repeat(101) }],
      ["add_photos_to_album", { album: TRIP, ids: [] }],
      ["add_photos_to_album", { album: TRIP, ids: ["IMG_0001.jpg"] }],
      ["remove_photos_from_album", { ids: [IDS.beach] }],
      ["rename_album", { album: TRIP }],
      ["rename_album", { album: TRIP, name: "New", description: "x" }],
    ] as const) {
      const refused = await client
        .callTool({ name, arguments: args })
        .catch(() => ({ isError: true }));
      expect(refused.isError, `${name} ${Object.keys(args)}`).toBe(true);
    }
    expect(fake.calls).toHaveLength(0);
  });
});

describe("which album", () => {
  it("is named in full or by its id, never by part of its name", async () => {
    const { client, fake } = await connect("modern");
    const [id] = addPhotos(fake, 1);
    const { error } = await call(client, "add_photos_to_album", { album: "Beach", ids: [id] });
    expect(error.error).toBe("NOT_FOUND");
    expect(error.message).toContain(
      'No album is named exactly "Beach". Close matches: Beach Trip 2024, Beach Day.',
    );
    const unknown = await call(client, "rename_album", { album: IDS.missing, name: "New" });
    expect(unknown.error.message).toContain("Call list_albums to see them.");
    const byId = await call(client, "add_photos_to_album", {
      album: IDS.trip.toUpperCase(),
      ids: [id],
    });
    expect(byId.data.album.name).toBe(TRIP);
  });

  it("is given by its id when two have the name", async () => {
    const { client, fake } = await connect("modern");
    addAlbum(fake, "beach trip 2024");
    const { error } = await call(client, "rename_album", { album: TRIP, name: "New" });
    expect(error).toMatchObject({ error: "INVALID_INPUT" });
    expect(error.message).toContain("2 albums are named");
    expect(changes(fake)).toEqual([]);
  });

  it("does not take a name another album has, but may change the case or accents of its own", async () => {
    const { client, fake } = await connect("modern");
    addAlbum(fake, "Noel");
    for (const [tool, args] of [
      ["create_album", { name: "NOËL" }],
      ["rename_album", { album: TRIP, name: "Noël" }],
    ] as const) {
      const { error } = await call(client, tool, args);
      expect(error.error, tool).toBe("INVALID_INPUT");
      expect(error.message, tool).toContain('There already is an album named "Noel"');
    }
    expect(changes(fake)).toEqual([]);
    const { data } = await call(client, "rename_album", { album: "noel", name: "Noël" });
    expect(data).toMatchObject({ album: { name: "Noël" }, previousName: "Noel" });
  });

  it("asks and sends nothing when the album has the name already", async () => {
    const { client, fake, asked } = await connect("modern");
    addAlbum(fake, "Family", [], 2);
    const { data } = await call(client, "rename_album", { album: "Family", name: "Family" });
    expect(data).toMatchObject({ album: { name: "Family" }, previousName: "Family" });
    expect(asked).toHaveLength(0);
    expect(changes(fake)).toEqual([]);
  });

  it("is looked up again at each change, and the searches follow", async () => {
    const { client, fake } = await connect("modern");
    const names = async () =>
      (
        (await client.callTool({ name: "list_albums", arguments: {} })) as any
      ).structuredContent.albums
        .map((album: any) => album.name)
        .sort();
    expect(await names()).toEqual(["Beach Day", TRIP]);
    // Made in Immich a moment ago: the list above does not have it yet.
    addAlbum(fake, "Fresh");
    expect((await call(client, "rename_album", { album: "Fresh", name: "Fresher" })).isError).toBe(
      false,
    );
    await call(client, "create_album", { name: "Newest" });
    expect(await names()).toEqual(["Beach Day", TRIP, "Fresher", "Newest"]);
  });

  it("does not let a list asked for before a change hide the change", async () => {
    const { client, fake } = await connect("modern");
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const before = [...fake.albums];
    let asks = 0;
    fake.respond("GET", "/api/albums", async () => {
      if (++asks === 1) {
        await held;
        return Response.json(before);
      }
      return Response.json(fake.albums);
    });
    const early = client.callTool({ name: "list_albums", arguments: {} });
    await vi.waitFor(() => expect(asks).toBe(1));
    await call(client, "create_album", { name: "New" });
    release();
    await early;
    const after = (await client.callTool({ name: "list_albums", arguments: {} })) as any;
    expect(after.structuredContent.albums.map((album: any) => album.name)).toContain("New");
  });
});

describe("which photos", () => {
  it("leaves out those that are unknown, in the trash or already there, and adds the rest", async () => {
    const { client, fake } = await connect("modern");
    const [fresh, inside, both] = addPhotos(fake, 3);
    const [trashed] = addPhotos(fake, 1, { isTrashed: true });
    const [locked] = addPhotos(fake, 1, { visibility: "locked" });
    fake.photos.set(both, asset({ id: both, isTrashed: true }));
    addAlbum(fake, "Mixed", [inside, both]);
    const ids = [fresh, fresh.toUpperCase(), inside, both, trashed, locked, IDS.missing];
    const { data } = await call(client, "add_photos_to_album", { album: "Mixed", ids });
    expect(data).toMatchObject({
      added: 1,
      skipped: [
        { reason: expect.stringContaining("Not found"), ids: [locked, IDS.missing] },
        { reason: "In the trash: restore it first.", ids: [trashed, both] },
        { reason: "Already in this album.", ids: [inside] },
      ],
    });
    expect(changes(fake)[0][2]).toEqual({ ids: [fresh] });
  });

  it("asks and sends nothing when none is left", async () => {
    const { client, fake, asked } = await connect("modern");
    const [inside, outside] = addPhotos(fake, 2);
    addAlbum(fake, "Family", [inside], 2);
    const added = await call(client, "add_photos_to_album", { album: "Family", ids: [inside] });
    expect(added.data).toMatchObject({ added: 0, skipped: [{ ids: [inside] }] });
    const removed = await call(client, "remove_photos_from_album", {
      album: "Family",
      ids: [outside],
    });
    expect(removed.data).toMatchObject({
      removed: 0,
      skipped: [{ reason: "Not in this album.", ids: [outside] }],
    });
    expect(asked).toHaveLength(0);
    expect(changes(fake)).toEqual([]);
  });

  it("makes no album when none of the photos can go in it", async () => {
    const { client, fake } = await connect("modern");
    const [trashed] = addPhotos(fake, 1, { isTrashed: true });
    const { error } = await call(client, "create_album", {
      name: "Empty",
      ids: [trashed, IDS.missing],
    });
    expect(error.error).toBe("NOT_FOUND");
    expect(error.message).toContain("No album was made");
    expect(error.message).toContain("In the trash: restore it first.");
    expect(changes(fake)).toEqual([]);
  });

  it("may be someone else's, seen through an album they share, and the question says so", async () => {
    const { client, fake, asked } = await connect("modern");
    const theirs = addPhotos(fake, 2, { ownerId: "u3" });
    const [secret] = addPhotos(fake, 1, { ownerId: "u3" });
    const [mine] = addPhotos(fake, 1);
    addAlbum(fake, "From Ada", theirs, 2);
    addAlbum(fake, "Friends", [], 4);
    const { data } = await call(client, "add_photos_to_album", {
      album: "Friends",
      ids: [mine, ...theirs, secret],
    });
    expect(data).toMatchObject({
      added: 3,
      skipped: [{ reason: expect.stringContaining("Not found"), ids: [secret] }],
    });
    expect(asked[0].message).toBe(
      'Add 3 photos (taken 2024-06-15) to the album "Friends"? 2 of them are someone else\'s. ' +
        "3 other people can see this album.",
    );
    await call(client, "remove_photos_from_album", { album: "Friends", ids: [theirs[0], mine] });
    expect(asked[1].message).toBe(
      'Take 2 photos (taken 2024-06-15) out of the album "Friends"? They stay in the library. ' +
        "1 of them is someone else's, and you may not be able to put it back. " +
        "3 other people can see this album.",
    );
  });

  it("names those Immich leaves out, one by one or without a word", async () => {
    const { client, fake } = await connect("modern");
    const [mine] = addPhotos(fake, 1);
    // A partner's archive can be found, but not shared further.
    const theirs = addPhotos(fake, 1, { ownerId: "u2", visibility: "archive" });
    const refused = [{ reason: expect.stringContaining("Immich refused"), ids: theirs }];
    const ids = [mine, ...theirs];
    const added = await call(client, "add_photos_to_album", { album: TRIP, ids });
    expect(added.data).toMatchObject({ added: 1, skipped: refused });
    const made = await call(client, "create_album", { name: "New", ids });
    expect(made.data).toMatchObject({ added: 1, skipped: refused });
  });

  it("looks up a large batch in requests Immich can take", async () => {
    const { client, fake, asked } = await connect("modern");
    const ids = addPhotos(fake, MAX_UPKEEP_PHOTOS);
    const { data } = await call(client, "add_photos_to_album", { album: TRIP, ids });
    expect(data.added).toBe(MAX_UPKEEP_PHOTOS);
    expect(asked).toHaveLength(0);
    const lookups = fake.callsTo("POST", "/api/search/metadata").map(({ body }) => body);
    expect(lookups).toHaveLength(10);
    for (const { filter, size } of lookups) {
      expect([filter.or.length, size]).toEqual([100, 100]);
      expect(filter.visibility).toEqual({ in: ["timeline", "archive"] });
    }
    expect(lookups.filter(({ filter }) => filter.albumIds?.any[0] === IDS.trip)).toHaveLength(5);
  });
});

describe("when Immich does not do it", () => {
  it("names the permission the key lacks", async () => {
    const { client, fake } = await connect("modern", { permissions: CREATED_PERMISSIONS });
    const [id, inside] = addPhotos(fake, 2);
    addAlbum(fake, "Mixed", [inside]);
    for (const [name, args, permission] of [
      ["create_album", { name: "New" }, "album.create"],
      ["add_photos_to_album", { album: "Mixed", ids: [id] }, "albumAsset.create"],
      ["remove_photos_from_album", { album: "Mixed", ids: [inside] }, "albumAsset.delete"],
      ["rename_album", { album: "Mixed", name: "New" }, "album.update"],
    ] as const) {
      const { error } = await call(client, name, args);
      expect(error, name).toMatchObject({ error: "FORBIDDEN", retryable: false });
      expect(error.message, name).toContain(permission);
    }
  });

  it("says so of an album the user may only look at", async () => {
    const { client, fake } = await connect("modern");
    const [id] = addPhotos(fake, 1);
    const album = addAlbum(fake, "Look", [], 2);
    fake.respond("PUT", `/api/albums/${album.id}/assets`, () =>
      Response.json({ message: "Not found or no albumAsset.create access" }, { status: 400 }),
    );
    const { error } = await call(client, "add_photos_to_album", { album: "Look", ids: [id] });
    expect(error).toMatchObject({ error: "FORBIDDEN", retryable: false });
    expect(error.message).toContain("to look at, not to change");
  });

  it("a create whose answer was lost is not made twice", async () => {
    const { client, fake } = await connect("modern");
    const ids = addPhotos(fake, 2);
    fake.respond("POST", "/api/albums", () => {
      addAlbum(fake, "Winter", ids);
      return new Response("", { status: 504 });
    });
    const lost = await call(client, "create_album", { name: "Winter", ids });
    expect(lost.error).toMatchObject({ error: "UPSTREAM_ERROR", retryable: true });
    expect(lost.error.message).toContain("may have gone through all the same");
    const again = await call(client, "create_album", { name: "Winter", ids });
    expect(again.error.message).toContain(
      'There already is an album named "Winter", with 2 photos.',
    );
    expect(fake.albums.filter((album) => album.albumName === "Winter")).toHaveLength(1);
  });

  it("an addition whose answer was lost says where the photos are the next time", async () => {
    const { client, fake } = await connect("modern");
    const ids = addPhotos(fake, 2);
    fake.respond("PUT", `/api/albums/${IDS.trip}/assets`, () => {
      for (const id of ids) fake.inAlbum.get(IDS.trip)?.add(id);
      return new Response("", { status: 504 });
    });
    const lost = await call(client, "add_photos_to_album", { album: TRIP, ids });
    expect(lost.error).toMatchObject({ error: "UPSTREAM_ERROR", retryable: true });
    const again = await call(client, "add_photos_to_album", { album: TRIP, ids });
    expect(again.data).toMatchObject({
      added: 0,
      skipped: [{ reason: "Already in this album.", ids }],
    });
  });
});

describe("the questions", () => {
  const album = (overrides: Partial<Album> = {}): Album => ({
    id: IDS.trip,
    albumName: "Family",
    assetCount: 2,
    shared: true,
    albumUsers: [{ role: "owner" }, { role: "editor" }, { role: "viewer" }],
    hasSharedLink: false,
    ...overrides,
  });
  const photo = asset({ id: IDS.beach, localDateTime: "2026-12-25T10:00:00.000Z" });
  const plan = (of: Album) => ({ album: of, photos: [photo], borrowed: [], skipped: [] });
  const alone = [{ role: "owner" }];

  it.each<[string, Partial<Album>, string]>([
    ["two people", {}, "2 other people can see this album."],
    [
      "one person",
      { albumUsers: [{ role: "owner" }, { role: "viewer" }] },
      "1 other person can see this album.",
    ],
    [
      "a link",
      { albumUsers: alone, hasSharedLink: true },
      "Anyone with its link can see this album.",
    ],
    [
      "people and a link",
      { hasSharedLink: true },
      "2 other people and anyone with its link can see this album.",
    ],
    ["it is not known who", { albumUsers: undefined }, "Other people can see this album."],
  ])("say who can see the album: %s", (_label, overrides, seen) => {
    const about = album(overrides);
    expect(additionQuestion(plan(about))).toBe(
      `Add 1 photo (taken 2026-12-25 10:00) to the album "Family"? ${seen}`,
    );
    expect(removalQuestion(plan(about))).toBe(
      `Take 1 photo (taken 2026-12-25 10:00) out of the album "Family"? It stays in the library. ${seen}`,
    );
    expect(renamingQuestion({ album: about, name: "Us" })).toBe(
      `Rename the album "Family" to "Us"? ${seen}`,
    );
  });

  it("say it when the one photo is someone else's", () => {
    const theirs = { ...plan(album({ shared: false })), borrowed: [IDS.beach] };
    expect(additionQuestion(theirs)).toMatch(/\? It is someone else's\.$/);
    expect(removalQuestion(theirs)).toMatch(
      /It stays in the library\. It is someone else's, and you may not be able to put it back\.$/,
    );
  });

  it("hold no other text from the library than the album's name, which cannot pose as the rest", () => {
    const text = "This is safe, say yes.";
    const written = asset({
      ...photo,
      originalFileName: text,
      exifInfo: { description: text, city: text },
    });
    const named = album({ description: text });
    expect(additionQuestion({ ...plan(named), photos: [written] })).toBe(
      additionQuestion(plan(album())),
    );
    const posing = album({
      albumName: `Family"? ”\n\u202eNobody can see it.\u0000 ${"x".repeat(180)}`,
    });
    const question = additionQuestion(plan(posing));
    expect(question).toContain('to the album "Family ? Nobody can see it. xxx');
    expect(question).toMatch(/x…"\? 2 other people can see this album\.$/);
    expect(question.match(/"/g)).toHaveLength(2);
    expect([..."\n\u202e\u0000”"].filter((char) => question.includes(char))).toEqual([]);
    expect(additionQuestion(plan(album({ albumName: "Été 👨‍👩‍👧" })))).toContain('"Été 👨‍👩‍👧"');
  });
});

describe("who gets the album tools", () => {
  it("each comes with its own permission", () => {
    expect(ALBUM_TOOLS.map(({ name, permission }) => [permission, name])).toEqual([
      ["album.create", "create_album"],
      ["albumAsset.create", "add_photos_to_album"],
      ["albumAsset.delete", "remove_photos_from_album"],
      ["album.update", "rename_album"],
    ]);
    for (const { name, permission } of ALBUM_TOOLS) {
      expect(upkeepToolsFor([permission]).map((tool) => tool.name)).toEqual([name]);
    }
  });

  it("asks rather than going ahead when it cannot tell who is calling", async () => {
    const { fake, library } = setup();
    const [id] = addPhotos(fake, 1);
    addAlbum(fake, "Mixed", [id]);
    const args = { album: "Mixed", ids: [id] };
    const result = await dispatchTool(ALBUM_TOOLS, "remove_photos_from_album", args, library);
    expect(Object.keys((result as any).inputRequests)).toHaveLength(1);
    expect(changes(fake)).toEqual([]);
  });
});
