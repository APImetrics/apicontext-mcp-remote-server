import { describe, expect, it } from "vitest";
import { Timestamp, type DocumentData } from "@google-cloud/firestore";
import { COLLECTIONS, createFirestoreStore, type DocLike, type FirestoreLike, type SnapshotLike } from "../src/store/firestore";
import type { GrantRecord, TokenRecord } from "../src/store/types";

/**
 * A stand-in for the Firestore client with the same document rules the store
 * relies on: a document id cannot be empty or contain a slash, a snapshot of
 * a missing document has no data, update() fails on a missing document, and
 * a transaction's reads see what was committed before it.
 */
function fakeFirestore(): FirestoreLike & { dump(collection: string): Map<string, DocumentData> } {
  const collections = new Map<string, Map<string, DocumentData>>();
  const col = (name: string) => collections.get(name) ?? collections.set(name, new Map()).get(name)!;
  const doc = (name: string, id: string): DocLike & { name: string; id: string } => {
    if (!id || id.includes("/")) throw new Error(`Invalid document id "${id}"`);
    const data = () => col(name).get(id);
    const snap = (): SnapshotLike => ({ exists: data() !== undefined, data: () => data() });
    return {
      name,
      id,
      get: async () => snap(),
      set: async (value) => void col(name).set(id, { ...value }),
      delete: async () => void col(name).delete(id),
    };
  };
  const asRef = (ref: DocLike) => ref as DocLike & { name: string; id: string };
  return {
    collection: (name) => ({ doc: (id) => doc(name, id) }),
    runTransaction: async (fn) =>
      fn({
        get: (ref) => asRef(ref).get(),
        update: (ref, patch) => {
          const r = asRef(ref);
          const current = col(r.name).get(r.id);
          if (!current) throw new Error("No document to update");
          col(r.name).set(r.id, { ...current, ...patch });
        },
        set: (ref, value) => {
          const r = asRef(ref);
          col(r.name).set(r.id, { ...value });
        },
        delete: (ref) => {
          const r = asRef(ref);
          col(r.name).delete(r.id);
        },
      }),
    dump: (name) => col(name),
  };
}

const future = () => Date.now() + 60_000;
const grant = (over: Partial<GrantRecord> = {}): GrantRecord => ({
  clientId: "c1",
  userId: "u1",
  scopes: [],
  encryptedProps: "v1",
  state: {},
  createdAt: 1000,
  expiresAt: future(),
  ...over,
});

describe("firestore store", () => {
  it("keys client documents by a hash, so a metadata document URL works as a client_id", async () => {
    const db = fakeFirestore();
    const store = createFirestoreStore({ databaseId: "x" }, db);
    const client = { client_id: "https://client.example/oauth/mcp-client.json", redirect_uris: ["https://client.example/cb"] };
    await store.clients.put(client, future());
    expect(await store.clients.get(client.client_id)).toEqual(client);
    const [key, data] = [...db.dump(COLLECTIONS.clients)][0];
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(data.client_id).toBe(client.client_id);
    expect(data.expireAt).toBeInstanceOf(Timestamp);
  });

  it("writes the TTL timestamp and refuses expired documents on read, even ones carrying only the timestamp", async () => {
    const db = fakeFirestore();
    const store = createFirestoreStore({ databaseId: "x" }, db);
    await store.clients.put({ client_id: "c1", redirect_uris: [] }, Date.now() - 1);
    expect(await store.clients.get("c1")).toBeUndefined();
    await store.clients.put({ client_id: "c2", redirect_uris: [] }, 0); // no expiry: far-future TTL
    expect(await store.clients.get("c2")).toBeDefined();
    const tok: TokenRecord = { kind: "access", clientId: "c1", grantId: "g1", scopes: [], expiresAt: Date.now() - 1 };
    await store.tokens.put("t1", tok);
    expect(await store.tokens.get("t1")).toBeUndefined();
    expect(await store.tokens.consume("t1")).toBeUndefined();
    expect(await store.tokens.claim("t1")).toBeUndefined();
  });

  it("consumes once, claims once and remembers the claim", async () => {
    const store = createFirestoreStore({ databaseId: "x" }, fakeFirestore());
    const tok: TokenRecord = { kind: "refresh", clientId: "c1", grantId: "g1", scopes: [], expiresAt: future() };
    await store.tokens.put("t1", tok);
    expect(await store.tokens.consume("t1")).toMatchObject({ grantId: "g1" });
    expect(await store.tokens.consume("t1")).toBeUndefined();
    await store.tokens.put("t2", tok);
    expect(await store.tokens.claim("t2")).toMatchObject({ first: true, value: { grantId: "g1" } });
    expect(await store.tokens.claim("t2")).toMatchObject({ first: false });
    expect((await store.tokens.get("t2"))?.usedAt).toBeTypeOf("number");
  });

  it("moves a record once, patched, with its TTL, and never an expired one", async () => {
    const db = fakeFirestore();
    const store = createFirestoreStore({ databaseId: "x" }, db);
    const tok: TokenRecord = { kind: "refresh", clientId: "c1", grantId: "g1", scopes: [], expiresAt: future() };
    await store.tokens.put("a", tok);
    expect(await store.tokens.move("a", "b", { usedAt: 5 })).toMatchObject({ grantId: "g1", usedAt: 5 });
    expect(await store.tokens.get("a")).toBeUndefined();
    expect(await store.tokens.get("b")).toMatchObject({ grantId: "g1", usedAt: 5 });
    expect(db.dump(COLLECTIONS.tokens).get("b")!.expireAt).toBeInstanceOf(Timestamp);
    expect(await store.tokens.move("a", "c", {})).toBeUndefined();
    await store.tokens.put("old", { ...tok, expiresAt: Date.now() - 1 });
    expect(await store.tokens.move("old", "d", {})).toBeUndefined();
    expect(db.dump(COLLECTIONS.tokens).has("d")).toBe(false);
    expect(db.dump(COLLECTIONS.tokens).has("old")).toBe(false);
  });

  it("patches a grant, replacing the state map, and will not revive an expired or missing one", async () => {
    const db = fakeFirestore();
    const store = createFirestoreStore({ databaseId: "x" }, db);
    await store.grants.put("g1", grant({ state: { projectId: "p1", projectName: "One" } }));
    await store.grants.update("g1", { state: { projectId: "p2" }, expiresAt: future() + 1000 });
    const g = await store.grants.get("g1");
    expect(g?.state).toEqual({ projectId: "p2" });
    expect(db.dump(COLLECTIONS.grants).get("g1")?.expireAt.toMillis()).toBe(g?.expiresAt);

    await store.grants.put("g2", grant({ expiresAt: Date.now() - 1 }));
    await store.grants.update("g2", { expiresAt: future() });
    expect(await store.grants.get("g2")).toBeUndefined();
    await expect(store.grants.update("missing", { encryptedProps: "x" })).resolves.toBeUndefined();
  });
});
