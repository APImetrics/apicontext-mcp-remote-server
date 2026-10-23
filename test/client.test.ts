import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiClient, type TokenHolder, type UpstreamTokens } from "../src/api/client";
import type { Env } from "../src/types";

const env = {
  AUTH0_DOMAIN: "qc-auth.example",
  AUTH0_CLIENT_ID: "cid",
  AUTH0_CLIENT_SECRET: "csecret",
  AUTH0_AUDIENCE: "https://api.example",
  API_BASE_URL: "https://api.example",
  MCP_SERVER_HOST: "https://mcp.example",
} as unknown as Env;

const request = {
  operationId: "x",
  method: "GET" as const,
  path: "/api/3/monitors/",
  query: {},
  headers: {},
  projectId: "p1",
  signal: AbortSignal.timeout(5000),
  maxResponseBytes: 1_000_000,
};

afterEach(() => vi.unstubAllGlobals());

describe("ApiClient token refresh", () => {
  it("refreshes an expiring upstream token, uses it, and reports it for persistence", async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes("/oauth/token")) {
        const body = new URLSearchParams(init!.body as string);
        expect(body.get("grant_type")).toBe("refresh_token");
        expect(body.get("refresh_token")).toBe("old-refresh");
        return new Response(JSON.stringify({ access_token: "new-access", refresh_token: "new-refresh", expires_in: 3600, token_type: "Bearer" }), {
          headers: { "content-type": "application/json" },
        });
      }
      expect((init!.headers as Record<string, string>).authorization).toBe("Bearer new-access");
      expect((init!.headers as Record<string, string>)["Apimetrics-Project-Id"]).toBe("p1");
      return new Response(JSON.stringify({ data: [] }), { headers: { "content-type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchMock);

    const tokens: TokenHolder = { accessToken: "old-access", refreshToken: "old-refresh", expiresAt: Date.now() - 1 };
    const persisted: UpstreamTokens[] = [];
    const client = new ApiClient(env, tokens, {
      persist: async (t) => {
        persisted.push(t);
      },
    });

    const res = await client.invoke(request);
    expect(res.status).toBe(200);
    expect(persisted).toHaveLength(1);
    expect(persisted[0]).toMatchObject({ accessToken: "new-access", refreshToken: "new-refresh" });
    expect(persisted[0].expiresAt).toBeGreaterThan(Date.now() + 3_500_000);

    // A second call within the lifetime does not refresh again.
    await client.invoke(request);
    expect(fetchMock.mock.calls.filter(([u]) => String(u).includes("/oauth/token"))).toHaveLength(1);
  });

  it("surfaces a failed refresh as a reconnect hint instead of an internal error", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("invalid_grant", { status: 403 })));
    const client = new ApiClient(env, { accessToken: "a", refreshToken: "r", expiresAt: 0 });
    await expect(client.invoke(request)).rejects.toThrow(/reconnect the MCP client/);
  });

  /** Auth0 answers one refresh with a new pair; the API accepts only the newest access token. */
  const upstream = (access: string, refresh: string) =>
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes("/oauth/token")) {
        return new Response(JSON.stringify({ access_token: access, refresh_token: refresh, expires_in: 3600, token_type: "Bearer" }), {
          headers: { "content-type": "application/json" },
        });
      }
      expect((init!.headers as Record<string, string>).authorization).toBe(`Bearer ${access}`);
      return new Response(JSON.stringify({ data: [] }), { headers: { "content-type": "application/json" } });
    });
  const tokenCalls = (fetchMock: ReturnType<typeof upstream>) => fetchMock.mock.calls.filter(([u]) => String(u).includes("/oauth/token")).length;

  it("refreshes once for concurrent calls from clients sharing a holder", async () => {
    const fetchMock = upstream("new-access", "new-refresh");
    vi.stubGlobal("fetch", fetchMock);
    const shared: TokenHolder = { accessToken: "old-access", refreshToken: "old-refresh", expiresAt: 0 };
    let saves = 0;
    const hooks = {
      persist: async () => {
        await new Promise((r) => setTimeout(r, 5));
        saves++;
      },
    };
    // Two sessions on the same grant, three calls in flight at once.
    const a = new ApiClient(env, shared, hooks);
    const b = new ApiClient(env, shared, hooks);
    const results = await Promise.all([a.invoke(request), b.invoke(request), a.invoke(request)]);
    expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(tokenCalls(fetchMock)).toBe(1);
    expect(saves).toBe(1);
    expect(shared).toMatchObject({ accessToken: "new-access", refreshToken: "new-refresh", unsaved: false });
  });

  it("does not report success until the rotated tokens are saved, and retries the save next time", async () => {
    const fetchMock = upstream("new-access", "new-refresh");
    vi.stubGlobal("fetch", fetchMock);
    const tokens: TokenHolder = { accessToken: "old-access", refreshToken: "old-refresh", expiresAt: 0 };
    const persist = vi.fn<(t: UpstreamTokens) => Promise<void>>().mockRejectedValueOnce(new Error("firestore down")).mockResolvedValue(undefined);
    const client = new ApiClient(env, tokens, { persist });

    await expect(client.invoke(request)).rejects.toThrow(/could not be saved/);
    expect(tokens).toMatchObject({ refreshToken: "new-refresh", unsaved: true });

    // The tokens are already rotated upstream, so the next call saves them rather than refreshing again.
    expect((await client.invoke(request)).status).toBe(200);
    expect(persist).toHaveBeenCalledTimes(2);
    expect(persist.mock.calls[1][0]).toMatchObject({ accessToken: "new-access", refreshToken: "new-refresh" });
    expect(tokenCalls(fetchMock)).toBe(1);
    expect(tokens.unsaved).toBe(false);
  });

  it("makes a call that arrives during the save wait for it, and not proceed until a save succeeds", async () => {
    const fetchMock = upstream("new-access", "new-refresh");
    vi.stubGlobal("fetch", fetchMock);
    const tokens: TokenHolder = { accessToken: "old-access", refreshToken: "old-refresh", expiresAt: 0 };
    let saveStarted!: () => void;
    const started = new Promise<void>((r) => (saveStarted = r));
    let finishSave!: (e: Error) => void;
    const persist = vi
      .fn<(t: UpstreamTokens) => Promise<void>>()
      .mockImplementationOnce(() => {
        saveStarted();
        return new Promise((_, reject) => (finishSave = reject));
      })
      .mockRejectedValueOnce(new Error("still down")) // the second call's retry of the save
      .mockResolvedValue(undefined);
    const client = new ApiClient(env, tokens, { persist });

    const first = client.invoke(request);
    await started; // tokens are rotated in the holder; the save is pending
    expect(tokens.accessToken).toBe("new-access");
    const second = client.invoke(request);
    finishSave(new Error("firestore down"));

    await expect(first).rejects.toThrow(/could not be saved/);
    // The second call waited for the save, saw it fail, retried it, and failed with that; no API call was made.
    await expect(second).rejects.toThrow(/could not be saved/);
    expect(fetchMock.mock.calls.some(([u]) => String(u).startsWith("https://api.example"))).toBe(false);

    // Once a save succeeds, calls go through, with one Auth0 refresh in all.
    expect((await client.invoke(request)).status).toBe(200);
    expect(persist).toHaveBeenCalledTimes(3);
    expect(tokenCalls(fetchMock)).toBe(1);
  });

  it("adopts newer persisted tokens instead of refreshing", async () => {
    const fetchMock = upstream("reloaded-access", "unused");
    vi.stubGlobal("fetch", fetchMock);
    const tokens: TokenHolder = { accessToken: "old-access", refreshToken: "old-refresh", expiresAt: 0 };
    const client = new ApiClient(env, tokens, {
      reload: async () => ({ accessToken: "reloaded-access", refreshToken: "reloaded-refresh", expiresAt: Date.now() + 3_600_000 }),
      persist: async () => {
        throw new Error("should not persist what was just loaded");
      },
    });
    expect((await client.invoke(request)).status).toBe(200);
    expect(tokenCalls(fetchMock)).toBe(0);
    expect(tokens).toMatchObject({ accessToken: "reloaded-access", refreshToken: "reloaded-refresh" });
  });
});
