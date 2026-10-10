import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiClient, type TokenHolder } from "../src/api/client";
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
    const persisted: TokenHolder[] = [];
    const client = new ApiClient(env, tokens, (t) => persisted.push(t));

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
});
