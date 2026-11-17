import { describe, expect, it } from "vitest";
import { createMemoryStore } from "../src/store/memory";
import type { GrantRecord, TokenRecord } from "../src/store/types";

/** The memory store's contract, which the Firestore store shares (src/store/types.ts). */
describe("memory store", () => {
  const grant = (over: Partial<GrantRecord> = {}): GrantRecord => ({
    clientId: "c1",
    userId: "u1",
    scopes: [],
    encryptedProps: "v1",
    state: {},
    createdAt: 1000,
    expiresAt: Date.now() + 60_000,
    ...over,
  });

  it("applies concurrent partial updates to one grant without losing either", async () => {
    const store = createMemoryStore();
    await store.grants.put("g1", grant());
    const later = Date.now() + 120_000;
    await Promise.all([
      store.grants.update("g1", { state: { projectId: "p1", projectName: "One" } }),
      store.grants.update("g1", { expiresAt: later }),
      store.grants.update("g1", { encryptedProps: "v2" }),
    ]);
    expect(await store.grants.get("g1")).toMatchObject({ state: { projectId: "p1", projectName: "One" }, expiresAt: later, encryptedProps: "v2" });
  });

  it("replaces the state map rather than merging into it", async () => {
    const store = createMemoryStore();
    await store.grants.put("g1", grant({ state: { projectId: "p1", projectName: "One" } }));
    await store.grants.update("g1", { state: { projectId: "p2" } });
    expect((await store.grants.get("g1"))!.state).toEqual({ projectId: "p2" });
  });

  it("hands a consumed record to exactly one of concurrent consumers", async () => {
    const store = createMemoryStore();
    const rec: TokenRecord = { kind: "refresh", clientId: "c1", grantId: "g1", scopes: [], expiresAt: Date.now() + 60_000 };
    await store.tokens.put("t1", rec);
    const results = await Promise.all([store.tokens.consume("t1"), store.tokens.consume("t1"), store.tokens.consume("t1")]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await store.tokens.get("t1")).toBeUndefined();
  });

  it("moves a record to exactly one of concurrent movers and consumers, patched, and never back", async () => {
    const store = createMemoryStore();
    const rec: TokenRecord = { kind: "refresh", clientId: "c1", grantId: "g1", scopes: [], expiresAt: Date.now() + 60_000 };
    await store.tokens.put("a", rec);
    const results = await Promise.all([store.tokens.move("a", "b", { usedAt: 1 }), store.tokens.consume("a"), store.tokens.move("a", "c", {})]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await store.tokens.get("a")).toBeUndefined();
    if (results[0]) expect(await store.tokens.get("b")).toMatchObject({ grantId: "g1", usedAt: 1 });
    // Nothing to move: nothing is written.
    expect(await store.tokens.move("a", "d", {})).toBeUndefined();
    expect(await store.tokens.get("d")).toBeUndefined();
  });

  it("claims a record for the first caller and tells later ones they are not first", async () => {
    const store = createMemoryStore();
    const rec: TokenRecord = { kind: "refresh", clientId: "c1", grantId: "g1", scopes: [], expiresAt: Date.now() + 60_000 };
    await store.tokens.put("t1", rec);
    const results = await Promise.all([store.tokens.claim("t1"), store.tokens.claim("t1")]);
    expect(results.map((r) => r?.first).sort()).toEqual([false, true]);
    const later = await store.tokens.claim("t1");
    expect(later).toMatchObject({ first: false, value: { grantId: "g1" } });
    expect((await store.tokens.get("t1"))?.usedAt).toBeTypeOf("number");
  });

  it("treats expired records as absent, for get, consume and update", async () => {
    let t = 1000;
    const store = createMemoryStore(() => t);
    await store.grants.put("g1", grant({ expiresAt: 2000 }));
    await store.tokens.put("t1", { kind: "access", clientId: "c1", grantId: "g1", scopes: [], expiresAt: 2000 });
    t = 2000;
    expect(await store.grants.get("g1")).toBeUndefined();
    expect(await store.tokens.consume("t1")).toBeUndefined();
    await store.grants.update("g1", { expiresAt: 5000 }); // cannot revive an expired grant
    expect(await store.grants.get("g1")).toBeUndefined();
  });
});
