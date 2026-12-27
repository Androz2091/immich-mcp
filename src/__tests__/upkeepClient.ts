/** A client on a server where the upkeep tools are on, and the user behind it. */
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { afterEach, expect, vi } from "vitest";
import { ImmichClient } from "../immich/client.js";
import type { Asset } from "../immich/types.js";
import { PhotoLibrary } from "../library/PhotoLibrary.js";
import { createServer } from "../main.js";
import { UPKEEP_PERMISSIONS } from "../tools/upkeep.js";
import { BASE, CREATED_PERMISSIONS, type FakeImmich, asset, fakeImmich } from "./fakeImmich.js";

export type Era = "legacy" | "modern";
export type Answer = {
  action: "accept" | "decline" | "cancel";
  content?: Record<string, unknown>;
};
/** What the user does at their first, second… question. */
type User = (fake: FakeImmich, nth: number) => Answer;
export const YES: Answer = { action: "accept", content: { confirm: true } };

const fakes: FakeImmich[] = [];
export const handles: Array<{ close: () => Promise<void> }> = [];

afterEach(async () => {
  await Promise.all(handles.splice(0).map((handle) => handle.close()));
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  // After every test: only calls that lose no photo and no album, and never with `force`.
  for (const fake of fakes.splice(0)) {
    for (const call of fake.calls) {
      if (call.method === "DELETE" && !call.path.startsWith("/api/api-keys/")) {
        expect(call.path).toMatch(/^\/api\/(assets|albums\/[^/]+\/assets)$/);
        if (call.path === "/api/assets") expect(call.body.force).toBe(false);
      }
      if (call.path.startsWith("/api/trash/")) expect(call.path).toBe("/api/trash/restore/assets");
    }
  }
});

export function setup(permissions = [...CREATED_PERMISSIONS, ...UPKEEP_PERMISSIONS]) {
  const fake = fakeImmich();
  fakes.push(fake);
  fake.apiKeys.set("k", permissions);
  const client = new ImmichClient({ baseUrl: BASE, apiKey: "k", timeoutMs: 30_000 }, fake.fetch);
  const library = new PhotoLibrary(client, { publicUrl: BASE, timeZone: "America/Chicago" });
  return { fake, client, library };
}

/** A photo id: `n` in its last digits. */
const photoId = (n: number) => `55555555-5555-4555-8555-${String(n).padStart(12, "0")}`;

export function addPhotos(
  fake: FakeImmich,
  count: number,
  overrides: Partial<Asset> = {},
): string[] {
  const ids = Array.from({ length: count }, (_, i) => photoId(fake.photos.size + i));
  for (const id of ids) fake.photos.set(id, asset({ id, ...overrides }));
  return ids;
}

interface ConnectOptions {
  answer?: Answer | User;
  elicits?: boolean;
  permissions?: string[];
}

/** A client on a server where upkeep is on, whose user gives `answer` to every question. */
export async function connect(
  era: Era,
  { answer = YES, elicits = true, permissions }: ConnectOptions = {},
): Promise<{ client: Client; fake: FakeImmich; asked: any[] }> {
  const { fake, library } = setup(permissions);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  handles.push(
    serveStdio(() => createServer(library, UPKEEP_PERMISSIONS), { transport: serverTransport }),
  );
  const client = new Client(
    { name: "upkeep-test", version: "0.0.0" },
    {
      versionNegotiation: { mode: era === "modern" ? { pin: "2026-07-28" } : "legacy" },
      ...(elicits ? { capabilities: { elicitation: { form: {} } } } : {}),
    },
  );
  const asked: any[] = [];
  if (elicits) {
    client.setRequestHandler("elicitation/create", async (request: any) => {
      asked.push(request.params);
      return (typeof answer === "function" ? answer(fake, asked.length) : answer) as any;
    });
  }
  await client.connect(clientTransport);
  return { client, fake, asked };
}

export async function call(client: Client, name: string, args: Record<string, unknown>) {
  const result = (await client.callTool({ name, arguments: args })) as any;
  return {
    isError: result.isError === true,
    data: result.structuredContent,
    error: result.isError ? JSON.parse(result.content[0].text) : undefined,
  };
}
