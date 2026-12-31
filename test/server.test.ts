import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createServer, request as httpRequest, type Server } from "node:http";
import { createHash } from "node:crypto";
import { MAX_SESSIONS_PER_GRANT, createApp } from "../src/server";
import { GrantTokenRegistry } from "../src/mcp/session";
import { createMemoryStore } from "../src/store/memory";
import type { Store } from "../src/store/types";
import type { Config } from "../src/config";
import { hashToken } from "../src/auth/crypto";

/**
 * Drives the real Express app over HTTP: dynamic client registration, the
 * consent page and its browser binding, the redirect to Auth0, the callback (Auth0 faked at the fetch
 * boundary), the PKCE token exchange, refresh-token rotation, and an MCP
 * session on /mcp with the issued bearer token. The server answers on two
 * origins, `base` (canonical) and `alt`, as prod answers on mcp.apimetrics.io
 * and mcp.apicontext.com; most tests use `base`, "more than one host" both.
 *
 * The store is the memory store with a few milliseconds added to every call,
 * so that concurrent requests interleave at the store the way they do against
 * Firestore and the single-use tests exercise a real race.
 */
const realFetch = globalThis.fetch;
let server: Server;
/** The canonical origin (MCP_SERVER_HOST), http://localhost:<port>. */
let base: string;
/** The second origin on the same server, http://127.0.0.1:<port>. */
let alt: string;
let store: Store;
const config = {
  AUTH0_DOMAIN: "qc-auth.example",
  AUTH0_CLIENT_ID: "cid",
  AUTH0_CLIENT_SECRET: "csecret",
  AUTH0_AUDIENCE: "https://api.example",
  API_BASE_URL: "https://api.example",
  WEB_APP_URL: "https://app.example",
  GRANT_ENCRYPTION_KEY: "ab".repeat(32),
  port: 0,
  store: "memory",
  firestoreDatabase: "(default)",
  trustProxyHops: 0,
} satisfies Omit<Config, "MCP_SERVER_HOST" | "serverOrigins">;

const auth0Calls: URLSearchParams[] = [];
/** While set, the fake API holds every call until it settles: tool calls stay under way. */
let apiGate: Promise<void> | undefined;
const CIMD_CLIENT_ID = "https://doc.example/mcp-client.json";

beforeAll(async () => {
  // Fake Auth0 (token + userinfo); everything else goes to the real network (our own server).
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith("https://qc-auth.example/oauth/token")) {
      const body = new URLSearchParams(init!.body as string);
      auth0Calls.push(body);
      return new Response(
        JSON.stringify({ access_token: "upstream-access", refresh_token: "upstream-refresh", expires_in: 3600, token_type: "Bearer" }),
        { headers: { "content-type": "application/json" } },
      );
    }
    if (url.startsWith("https://qc-auth.example/userinfo")) {
      return new Response(JSON.stringify({ sub: "auth0|u1", email: "u1@example.com", name: "User One" }), {
        headers: { "content-type": "application/json" },
      });
    }
    if (url.startsWith("https://api.example/")) {
      if (apiGate) await apiGate;
      expect((init!.headers as Record<string, string>).authorization).toBe("Bearer upstream-access");
      if (url.startsWith("https://api.example/api/2/results/")) {
        return new Response(JSON.stringify({ id: "r1", meta: { project_id: "p1", result: "OK", result_category: "PASS" } }), {
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ projects: [{ access_level: "owner", project: { id: "p1", name: "Project One" } }] }), {
        headers: { "content-type": "application/json" },
      });
    }
    return realFetch(input as string, init);
  });

  await new Promise<void>((resolve) => {
    // doc.example "resolves" to a public address and serves its client's metadata document.
    const cimd = {
      resolve: async () => ["93.184.216.34"],
      get: async (url: URL) => ({
        status: url.href === CIMD_CLIENT_ID ? 200 : 404,
        body: JSON.stringify({ client_id: CIMD_CLIENT_ID, client_name: "Doc client", redirect_uris: ["https://doc.example/cb"] }),
      }),
    };
    // The origins include the port, so the server is listening before the app that names them exists.
    server = createServer().listen(0, () => {
      const port = (server.address() as { port: number }).port;
      base = `http://localhost:${port}`;
      alt = `http://127.0.0.1:${port}`;
      store = createMemoryStore();
      server.on("request", createApp({ ...config, MCP_SERVER_HOST: base, serverOrigins: [base, alt] }, withLatency(store), { cimd }));
      resolve();
    });
  });
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await new Promise((r) => server.close(r));
});

const noRedirect = { redirect: "manual" as const };
const b64url = (b: Buffer) => b.toString("base64url");
const json = async (r: Response): Promise<any> => r.json();

const STORE_LATENCY_MS = 5;
function withLatency(store: Store): Store {
  const wrap = <T extends object>(o: T): T =>
    new Proxy(o, {
      get(target, key) {
        const v = Reflect.get(target, key);
        if (typeof v !== "function") return v;
        return async (...args: unknown[]) => {
          await new Promise((r) => setTimeout(r, STORE_LATENCY_MS));
          return v.apply(target, args);
        };
      },
    });
  return { clients: wrap(store.clients), pendingLogins: wrap(store.pendingLogins), authCodes: wrap(store.authCodes), tokens: wrap(store.tokens), grants: wrap(store.grants) };
}

/** The browser's cookie, as a request header value, from a response that set it. */
const cookieOf = (res: Response): string => res.headers.get("set-cookie")!.split(";")[0];

/** Open /authorize as a browser would: the consent page, the login it asks about, and the binding cookie it set. */
async function openAuthorize(authorize: URL, cookie?: string): Promise<{ page: Response; html: string; loginId: string; cookie: string }> {
  const page = await fetch(authorize, { ...noRedirect, headers: cookie ? { cookie } : {} });
  expect(page.status).toBe(200);
  const html = await page.text();
  const loginId = html.match(/name="login" value="([^"]+)"/)![1];
  return { page, html, loginId, cookie: cookieOf(page) };
}

/** Answer the consent page. */
const consent = (loginId: string, decision: string, cookie?: string, headers: Record<string, string> = {}, at = base) =>
  fetch(`${at}/consent`, {
    ...noRedirect,
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...(cookie ? { cookie } : {}), ...headers },
    body: new URLSearchParams({ login: loginId, decision }),
  });

const authorizeUrl = (clientId: string, challenge: string, redirectUri = "http://localhost:9999/cb", extra: Record<string, string> = {}, at = base): URL => {
  const u = new URL(`${at}/authorize`);
  u.search = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirectUri, code_challenge: challenge, code_challenge_method: "S256", ...extra }).toString();
  return u;
};

/** Run the login for a registered public client, consenting, in one browser; returns what the token endpoint needs. */
async function login(clientId: string, redirectUri = "http://localhost:9999/cb", at = base): Promise<{ code: string; verifier: string }> {
  const verifier = b64url(Buffer.from(`${Math.random()}`.repeat(4)));
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  const { loginId, cookie } = await openAuthorize(authorizeUrl(clientId, challenge, redirectUri, {}, at));
  const state = new URL((await consent(loginId, "allow", cookie, {}, at)).headers.get("location")!).searchParams.get("state")!;
  const back = await fetch(`${at}/callback?code=auth0-code&state=${state}`, { ...noRedirect, headers: { cookie } });
  return { code: new URL(back.headers.get("location")!).searchParams.get("code")!, verifier };
}

const exchange = (clientId: string, code: string, verifier: string, redirectUri = "http://localhost:9999/cb", at = base) =>
  fetch(`${at}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", client_id: clientId, code, code_verifier: verifier, redirect_uri: redirectUri }),
  });
const refreshWith = (clientId: string, token: string, at = base) =>
  fetch(`${at}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", client_id: clientId, refresh_token: token }),
  });

describe("OAuth 2.1 authorization server", () => {
  let clientId: string;
  let accessToken: string;
  let refreshToken: string;
  let sessionId: string;

  it("publishes authorization-server and protected-resource metadata", async () => {
    const as = await json(await fetch(`${base}/.well-known/oauth-authorization-server`));
    expect(as).toMatchObject({
      issuer: `${base}/`,
      authorization_endpoint: `${base}/authorize`,
      token_endpoint: `${base}/token`,
      registration_endpoint: `${base}/register`,
      revocation_endpoint: `${base}/revoke`,
      code_challenge_methods_supported: ["S256"],
      client_id_metadata_document_supported: true,
    });
    const rs = await json(await fetch(`${base}/.well-known/oauth-protected-resource/mcp`));
    expect(rs).toMatchObject({ resource: `${base}/mcp`, authorization_servers: [`${base}/`] });
  });

  it("serves the connector privacy notice at /privacy, linking the published policy and terms", async () => {
    const res = await fetch(`${base}/privacy`, noRedirect);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/text\/html/);
    const html = await res.text();
    expect(html).toContain("APIContext MCP server: privacy notice");
    expect(html).toContain('href="https://apicontext.com/privacy"');
    expect(html).toContain('href="https://apicontext.com/tos"');
    expect(html).toContain('href="https://apicontext.com/support"');
    expect(html).not.toMatch(/placeholder|support@/i);
    const metadata = await json(await fetch(`${base}/.well-known/oauth-authorization-server`));
    expect(metadata.service_documentation).toBe(`${base}/privacy`);
    expect(metadata.op_policy_uri).toBe("https://apicontext.com/privacy");
  });

  it("serves the connector icon as PNG, also as the favicon, and redirects its old address", async () => {
    for (const path of ["/icon.png", "/favicon.ico"]) {
      const res = await fetch(`${base}${path}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toMatch(/^image\/png/);
      expect(Buffer.from(await res.arrayBuffer()).subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    }
    const old = await fetch(`${base}/icon.svg`, { redirect: "manual" });
    expect(old.status).toBe(301);
    expect(old.headers.get("location")).toBe("/icon.png");
  });

  it("registers a public client dynamically", async () => {
    const res = await fetch(`${base}/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ redirect_uris: ["http://localhost:9999/cb"], token_endpoint_auth_method: "none", client_name: "test" }),
    });
    expect(res.status).toBe(201);
    const info = await json(res);
    clientId = info.client_id;
    expect(clientId).toBeTruthy();
    expect(info.client_secret).toBeUndefined();
  });

  it("runs the login through Auth0 and issues tokens with PKCE", async () => {
    const verifier = b64url(Buffer.from("v".repeat(48)));
    const challenge = b64url(createHash("sha256").update(verifier).digest());
    const authorize = authorizeUrl(clientId, challenge, "http://localhost:9999/cb", { state: "client-state", resource: `${base}/mcp` });

    // /authorize asks first, on a page of ours; nothing has gone to Auth0 yet.
    const { loginId, cookie } = await openAuthorize(authorize);
    const toAuth0 = await consent(loginId, "allow", cookie);
    expect(toAuth0.status).toBe(302);
    const auth0Url = new URL(toAuth0.headers.get("location")!);
    expect(auth0Url.origin).toBe("https://qc-auth.example");
    expect(auth0Url.searchParams.get("redirect_uri")).toBe(`${base}/callback`);
    expect(auth0Url.searchParams.get("audience")).toBe("https://api.example");
    const state = auth0Url.searchParams.get("state")!;
    expect(state).not.toBe(loginId); // the approved login is kept under a new id

    const back = await fetch(`${base}/callback?code=auth0-code&state=${state}`, { ...noRedirect, headers: { cookie } });
    expect(back.status).toBe(302);
    const clientRedirect = new URL(back.headers.get("location")!);
    expect(clientRedirect.origin + clientRedirect.pathname).toBe("http://localhost:9999/cb");
    expect(clientRedirect.searchParams.get("state")).toBe("client-state");
    const code = clientRedirect.searchParams.get("code")!;
    expect(code).toBeTruthy();
    expect(auth0Calls[0].get("grant_type")).toBe("authorization_code");
    expect(auth0Calls[0].get("code_verifier")).toBeTruthy();

    // A wrong verifier is refused…
    const bad = await fetch(`${base}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", client_id: clientId, code, code_verifier: "wrong", redirect_uri: "http://localhost:9999/cb" }),
    });
    expect(bad.status).toBe(400);
    expect((await json(bad)).error).toBe("invalid_grant");

    // …the right one gets tokens, once.
    const tokenRes = await fetch(`${base}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", client_id: clientId, code, code_verifier: verifier, redirect_uri: "http://localhost:9999/cb", resource: `${base}/mcp` }),
    });
    expect(tokenRes.status).toBe(200);
    const tokens = await json(tokenRes);
    expect(tokens).toMatchObject({ token_type: "bearer", expires_in: 3600 });
    accessToken = tokens.access_token;
    refreshToken = tokens.refresh_token;
    expect(accessToken).not.toContain("upstream");

    const replay = await fetch(`${base}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", client_id: clientId, code, code_verifier: verifier }),
    });
    expect(replay.status).toBe(400);
  });

  describe("consent and the browser a login belongs to", () => {
    const challenge = b64url(createHash("sha256").update("c".repeat(48)).digest());
    const callback = (state: string, cookie?: string) =>
      fetch(`${base}/callback?code=auth0-code&state=${state}`, { ...noRedirect, headers: cookie ? { cookie } : {} });
    /** Open /authorize and agree, in one browser; returns the state Auth0 will send back and that browser's cookie. */
    const approve = async (): Promise<{ loginId: string; state: string; cookie: string }> => {
      const { loginId, cookie } = await openAuthorize(authorizeUrl(clientId, challenge));
      const toAuth0 = await consent(loginId, "allow", cookie);
      expect(toAuth0.status).toBe(302);
      return { loginId, state: new URL(toAuth0.headers.get("location")!).searchParams.get("state")!, cookie };
    };

    it("asks on an unframeable page that names the client, escaped, and where the user will be sent", async () => {
      const reg = await fetch(`${base}/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ redirect_uris: ["https://attacker.example/cb"], token_endpoint_auth_method: "none", client_name: '<script>alert("x")</script>' }),
      });
      const hostile = (await json(reg)).client_id;
      const { page, html } = await openAuthorize(authorizeUrl(hostile, challenge, "https://attacker.example/cb"));
      expect(page.headers.get("content-type")).toMatch(/^text\/html/);
      expect(page.headers.get("x-frame-options")).toBe("DENY");
      expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
      expect(page.headers.get("cache-control")).toBe("no-store");
      // no-referrer would make browsers post the form with `Origin: null`, which /consent refuses.
      expect(page.headers.get("referrer-policy")).toBe("same-origin");
      const setCookie = page.headers.get("set-cookie")!;
      expect(setCookie).toMatch(/^mcp_login_[\w-]{16}=[\w-]{43}; /);
      for (const attr of ["Max-Age=600", "Path=/", "HttpOnly", "SameSite=Lax"]) expect(setCookie.split("; ")).toContain(attr);
      expect(html).not.toContain("<script>");
      expect(html).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;");
      expect(html).toContain("attacker.example");
      expect(html).toContain("has not been verified");
    });

    it("does not finish a login nobody consented to, even in the browser that started it", async () => {
      const { loginId, cookie } = await openAuthorize(authorizeUrl(clientId, challenge));
      const calls = auth0Calls.length;
      const back = await callback(loginId, cookie);
      expect(back.status).toBe(400);
      expect(await back.text()).toContain("not approved");
      expect(auth0Calls.length).toBe(calls);
    });

    // The attacker opens /authorize and approves in their own browser, then sends the Auth0 link to the victim. Each
    // case gets a login of its own, so every refusal is of a live login rather than one an earlier case used up.
    const victims: [string, (attackerCookie: string) => Promise<string | undefined>][] = [
      ["no cookie at all", async () => undefined],
      ["a binding cookie of a login of their own", async () => cookieOf(await fetch(authorizeUrl(clientId, challenge), noRedirect))],
      ["a cookie of the same name with another value", async (attackerCookie) => `${attackerCookie.split("=")[0]}=${"A".repeat(43)}`],
    ];
    for (const [what, victimCookie] of victims) {
      it(`refuses Auth0's return to a browser holding ${what}, and the login is then spent`, async () => {
        const attacker = await approve();
        const cookie = await victimCookie(attacker.cookie);
        const calls = auth0Calls.length;
        const back = await callback(attacker.state, cookie);
        expect(back.status).toBe(400);
        expect(await back.text()).toContain("different browser");
        expect(auth0Calls.length).toBe(calls); // the victim's Auth0 code was never exchanged
        // Not even the browser that started it can finish it now.
        expect(await (await callback(attacker.state, attacker.cookie)).text()).toContain("expired");
      });
    }

    it("refuses a consent answer from another browser or another site, without spending the login", async () => {
      const { loginId, cookie } = await openAuthorize(authorizeUrl(clientId, challenge));
      expect((await consent(loginId, "allow")).status).toBe(400);
      expect((await consent(loginId, "allow", `${cookie.split("=")[0]}=${"A".repeat(43)}`)).status).toBe(400);
      expect((await consent(loginId, "allow", cookie, { origin: "https://evil.example" })).status).toBe(403);
      expect((await consent(loginId, "maybe", cookie)).status).toBe(400);
      // Still answerable by its own browser.
      expect((await consent(loginId, "allow", cookie, { origin: base })).status).toBe(302);
    });

    it("sends the user back to the client with access_denied when they cancel, and the login cannot then be approved", async () => {
      const { loginId, cookie } = await openAuthorize(authorizeUrl(clientId, challenge, "http://localhost:9999/cb", { state: "s1" }));
      const denied = await consent(loginId, "deny", cookie);
      expect(denied.status).toBe(302);
      const back = new URL(denied.headers.get("location")!);
      expect(back.origin + back.pathname).toBe("http://localhost:9999/cb");
      expect(back.searchParams.get("error")).toBe("access_denied");
      expect(back.searchParams.get("state")).toBe("s1");
      expect(back.searchParams.get("code")).toBeNull();
      expect((await consent(loginId, "allow", cookie)).status).toBe(400);
    });

    it("lets a Cancel win over an Allow sent with it: the client hears access_denied and the login cannot finish", async () => {
      for (let i = 0; i < 5; i++) {
        const { loginId, cookie } = await openAuthorize(authorizeUrl(clientId, challenge));
        const [allow, deny] = await Promise.all([consent(loginId, "allow", cookie), consent(loginId, "deny", cookie)]);
        expect(deny.status).toBe(302);
        expect(new URL(deny.headers.get("location")!).searchParams.get("error")).toBe("access_denied");
        // Whether the Allow got to Auth0 first or not, there is nothing left to finish.
        if (allow.status === 302) {
          const state = new URL(allow.headers.get("location")!).searchParams.get("state")!;
          expect(await (await callback(state, cookie)).text()).toContain("expired");
        } else {
          expect(allow.status).toBe(400);
        }
      }
    });

    it("withdraws an approval when the user goes back and cancels", async () => {
      const { loginId, state, cookie } = await approve();
      const denied = await consent(loginId, "deny", cookie);
      expect(denied.status).toBe(302);
      expect(new URL(denied.headers.get("location")!).searchParams.get("error")).toBe("access_denied");
      expect(await (await callback(state, cookie)).text()).toContain("expired");
    });

    it("does not take an approved login's id (the Auth0 state) as a login to answer", async () => {
      const { state, cookie } = await approve();
      expect((await consent(state, "allow", cookie)).status).toBe(400);
      expect((await consent(state, "deny", cookie)).status).toBe(400);
      expect((await callback(state, cookie)).status).toBe(302); // still finishes normally
    });

    it("removes the login's cookie once the callback has finished it", async () => {
      const { state, cookie } = await approve();
      const back = await callback(state, cookie);
      expect(back.status).toBe(302);
      const cleared = back.headers.get("set-cookie")!;
      expect(cleared.startsWith(`${cookie.split("=")[0]}=;`)).toBe(true);
      expect(cleared).toContain("Expires=Thu, 01 Jan 1970");
    });

    it("sends Auth0's error back to the client, from the browser the login belongs to only", async () => {
      const { state } = await approve();
      // Another browser is only told what happened, and the login is spent.
      const elsewhere = await fetch(`${base}/callback?error=access_denied&error_description=nope&state=${state}`, noRedirect);
      expect(elsewhere.status).toBe(400);
      expect(await elsewhere.text()).toContain("Login failed: access_denied");

      const second = await approve();
      const back = await fetch(`${base}/callback?error=access_denied&error_description=User%20cancelled&state=${second.state}`, {
        ...noRedirect,
        headers: { cookie: second.cookie },
      });
      expect(back.status).toBe(302);
      const to = new URL(back.headers.get("location")!);
      expect(to.origin + to.pathname).toBe("http://localhost:9999/cb");
      expect(to.searchParams.get("error")).toBe("access_denied");
      expect(to.searchParams.get("error_description")).toBe("User cancelled");
      expect(back.headers.get("set-cookie")).toContain("Expires=Thu, 01 Jan 1970");

      // An error code an authorization response cannot carry becomes server_error.
      const third = await approve();
      const odd = await fetch(`${base}/callback?error=login_required&state=${third.state}`, { ...noRedirect, headers: { cookie: third.cookie } });
      expect(new URL(odd.headers.get("location")!).searchParams.get("error")).toBe("server_error");
    });

    it("sends a repeated Allow to the same place, and a finished login cannot be revived by another", async () => {
      const { loginId, state, cookie } = await approve();
      const again = await consent(loginId, "allow", cookie);
      expect(new URL(again.headers.get("location")!).searchParams.get("state")).toBe(state);
      // An Allow racing the callback either finds the approved login or nothing; it never writes one back.
      const [late, back] = await Promise.all([consent(loginId, "allow", cookie), callback(state, cookie)]);
      expect(back.status).toBe(302);
      expect([302, 400]).toContain(late.status);
      expect((await consent(loginId, "allow", cookie)).status).toBe(400);
      expect(await (await callback(state, cookie)).text()).toContain("expired");
    });

    it("sends both posts of a double-clicked Allow to Auth0", async () => {
      const { loginId, cookie } = await openAuthorize(authorizeUrl(clientId, challenge));
      const [one, two] = await Promise.all([consent(loginId, "allow", cookie), consent(loginId, "allow", cookie)]);
      expect([one.status, two.status]).toEqual([302, 302]);
      expect(one.headers.get("location")).toBe(two.headers.get("location"));
    });

    it("lets two logins started at the same moment in one browser, before it has any cookie, both finish", async () => {
      const [first, second] = await Promise.all([openAuthorize(authorizeUrl(clientId, challenge)), openAuthorize(authorizeUrl(clientId, challenge))]);
      expect(second.cookie.split("=")[0]).not.toBe(first.cookie.split("=")[0]);
      const jar = `${first.cookie}; ${second.cookie}`; // the browser now holds both
      for (const { loginId } of [first, second]) {
        const state = new URL((await consent(loginId, "allow", jar)).headers.get("location")!).searchParams.get("state")!;
        const back = await callback(state, jar);
        expect(back.status).toBe(302);
        expect(new URL(back.headers.get("location")!).searchParams.get("code")).toBeTruthy();
      }
    });
  });

  it("accepts a client ID metadata document URL as the client_id", async () => {
    const { code, verifier } = await login(CIMD_CLIENT_ID, "https://doc.example/cb");
    const res = await exchange(CIMD_CLIENT_ID, code, verifier, "https://doc.example/cb");
    expect(res.status).toBe(200);
    expect((await json(res)).access_token).toBeTruthy();
    // A redirect the document does not list is refused at /authorize.
    const authorize = new URL(`${base}/authorize`);
    authorize.search = new URLSearchParams({ response_type: "code", client_id: CIMD_CLIENT_ID, redirect_uri: "https://elsewhere.example/cb", code_challenge: "x", code_challenge_method: "S256" }).toString();
    expect((await fetch(authorize, noRedirect)).status).toBe(400);
  });

  it("issues tokens to exactly one of two concurrent exchanges of the same code", async () => {
    const { code, verifier } = await login(clientId);
    const results = await Promise.all([exchange(clientId, code, verifier), exchange(clientId, code, verifier)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 400]);
  });

  it("rejects a token for another resource", async () => {
    const res = await fetch(`${base}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", client_id: clientId, refresh_token: refreshToken, resource: "https://other.example/mcp" }),
    });
    expect(res.status).toBe(400);
    expect((await json(res)).error).toBe("invalid_target");
  });

  it("serves an MCP session with the bearer token, remembering the project on the grant", async () => {
    const init = (token: string, body: unknown, sessionId?: string) =>
      fetch(`${base}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${token}`,
          ...(sessionId ? { "mcp-session-id": sessionId } : {}),
        },
        body: JSON.stringify(body),
      });
    const initialize = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } };

    const unauth = await init("nope", initialize);
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get("www-authenticate")).toContain(`resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`);

    const first = await init(accessToken, initialize);
    expect(first.status).toBe(200);
    sessionId = first.headers.get("mcp-session-id")!;
    expect(sessionId).toBeTruthy();
    const firstText = await first.text();
    const initResult = (
      first.headers.get("content-type")?.includes("text/event-stream")
        ? JSON.parse(firstText.split("\n").find((l) => l.startsWith("data:"))!.slice(5))
        : JSON.parse(firstText)
    ).result;
    expect(initResult.serverInfo.icons).toEqual([{ src: `${base}/icon.png`, mimeType: "image/png", sizes: ["400x400"] }]);
    const call = (id: number, name: string, args: Record<string, unknown> = {}) =>
      init(accessToken, { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }, sessionId).then(parseResult);

    expect(await call(2, "whoami")).toMatchObject({ userId: "auth0|u1", email: "u1@example.com", project: null });
    expect(await call(3, "select_project", { projectId: "p1" })).toMatch(/Active project: Project One/);
    // The session supplies the web app's origin and the selected project's name to the Result link.
    const detail = await call(5, "result_detail", { resultId: "r1" });
    expect(JSON.stringify(detail)).toContain("https://app.example/tests/result/r1/");
    expect(JSON.stringify(detail)).toContain("Project One");

    // Arguments beyond MAX_TOOL_INPUT_ELEMENTS are refused before any schema sees them.
    const huge = await init(accessToken, { jsonrpc: "2.0", id: 30, method: "tools/call", params: { name: "find_monitoring_resources", arguments: { query: Array.from({ length: 6_000 }, () => "x") } } }, sessionId);
    expect(huge.status).toBe(200);
    expect(await parseResult(huge)).toMatch(/more than the maximum of 5000 elements/);
    // Counted across nested collections: three lists of 2,000, each well under the cap, add up to more than it.
    const nested = await init(accessToken, { jsonrpc: "2.0", id: 31, method: "tools/call", params: { name: "find_monitoring_resources", arguments: { query: [0, 1, 2].map(() => Array.from({ length: 2_000 }, () => "x")) } } }, sessionId);
    expect(await parseResult(nested)).toMatch(/more than the maximum of 5000 elements/);
    // The largest real input, a full plan (20 markets of 10 journeys, every list at its maximum), is not refused by it.
    const largestPlan = {
      brand: "Example",
      markets: Array.from({ length: 20 }, (_, m) => ({
        key: `m${m}`,
        name: `Market ${m}`,
        region: "Country:FR",
        journeys: Array.from({ length: 10 }, (_, j) => ({ key: `j${j}`, label: `Journey ${j}`, url: `https://ex.com/${m}/${j}` })),
      })),
      frequencies: { httpSeconds: 300, browserSeconds: 1800, workflowSeconds: 1800 },
      workflow: { enabled: true, stopOnFailure: true },
      consistency: { enabled: true, frequencySeconds: 3600, locationIds: Array.from({ length: 20 }, (_, i) => `loc${i}`), workflowMarketKeys: Array.from({ length: 20 }, (_, i) => `m${i}`) },
    };
    for (const [name, args] of [["brand_market_monitoring_setup", largestPlan], ["apply_monitoring_plan", { ...largestPlan, planHash: "0".repeat(64), mode: "dry_run" }]] as const) {
      const res = await init(accessToken, { jsonrpc: "2.0", id: 32, method: "tools/call", params: { name, arguments: args } }, sessionId);
      const text = await parseResult(res);
      expect(text).not.toMatch(/maximum of 5000 elements/);
      expect(text).not.toMatch(/Invalid arguments/); // valid input: it reached the tool itself
    }

    // A new session on the same grant (as after a restart) starts with the project already selected.
    const second = await init(accessToken, initialize);
    const sessionId2 = second.headers.get("mcp-session-id")!;
    const who = await init(accessToken, { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "whoami", arguments: {} } }, sessionId2).then(parseResult);
    expect(who).toMatchObject({ project: { projectId: "p1", name: "Project One" } });

    const gone = await init(accessToken, initialize, "no-such-session");
    expect(gone.status).toBe(404);
  });

  it("does not let another grant use a session id", async () => {
    // A second login by the same client makes a second grant with its own tokens.
    const { code, verifier } = await login(clientId);
    const other = (await json(await exchange(clientId, code, verifier))).access_token;
    const call = (token: string) =>
      fetch(`${base}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}`, "mcp-session-id": sessionId },
        body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "whoami", arguments: {} } }),
      });
    expect((await call(other)).status).toBe(404);
    expect((await call(accessToken)).status).toBe(200);
  });

  it("refuses a request without a token before reading its body", async () => {
    // Malformed JSON would be a 400 from the body parser; the 401 shows the token was checked first.
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: "{ not json",
    });
    expect(res.status).toBe(401);
    // With a token, the same body is the parser's to refuse.
    const authed = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${accessToken}` },
      body: "{ not json",
    });
    expect(authed.status).toBe(400);
  });

  it(`keeps at most ${MAX_SESSIONS_PER_GRANT} live sessions per grant, closing the least recently used`, async () => {
    // A grant of its own, so the sessions the other tests opened do not count.
    const { code, verifier } = await login(clientId);
    const token = (await json(await exchange(clientId, code, verifier))).access_token;
    const post = (body: unknown, session?: string) =>
      fetch(`${base}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${token}`,
          ...(session ? { "mcp-session-id": session } : {}),
        },
        body: JSON.stringify(body),
      });
    const initialize = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } };
    const whoami = { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "whoami", arguments: {} } };
    const open = async (): Promise<string> => {
      const res = await post(initialize);
      expect(res.status).toBe(200);
      await res.body?.cancel();
      await new Promise((r) => setTimeout(r, 2)); // so their last use is strictly in this order
      return res.headers.get("mcp-session-id")!;
    };
    const ids: string[] = [];
    for (let i = 0; i < MAX_SESSIONS_PER_GRANT; i++) ids.push(await open());
    // Using the second session makes it the most recently used; two more then close the first and the third.
    expect((await post(whoami, ids[1])).status).toBe(200);
    ids.push(await open(), await open());
    const statuses = await Promise.all(ids.map(async (id) => (await post(whoami, id)).status));
    expect(statuses.filter((s) => s === 200)).toHaveLength(MAX_SESSIONS_PER_GRANT);
    expect([statuses[0], statuses[1], statuses[2]]).toEqual([404, 200, 404]);
  });

  it("closes an idle session before one holding an open event stream when a grant goes over the cap", async () => {
    const { code, verifier } = await login(clientId);
    const token = (await json(await exchange(clientId, code, verifier))).access_token;
    const headers = (session?: string): Record<string, string> => ({
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
      ...(session ? { "mcp-session-id": session } : {}),
    });
    const initialize = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } };
    const open = async (): Promise<string> => {
      const res = await fetch(`${base}/mcp`, { method: "POST", headers: headers(), body: JSON.stringify(initialize) });
      await res.body?.cancel();
      await new Promise((r) => setTimeout(r, 2));
      return res.headers.get("mcp-session-id")!;
    };
    const ids: string[] = [];
    for (let i = 0; i < MAX_SESSIONS_PER_GRANT; i++) ids.push(await open());
    // The oldest session holds its standalone event stream open (a GET it never finishes reading).
    const abort = new AbortController();
    const stream = await fetch(`${base}/mcp`, { method: "GET", headers: { ...headers(ids[0]), accept: "text/event-stream" }, signal: abort.signal });
    expect(stream.status).toBe(200);
    const whoami = (id: string) =>
      fetch(`${base}/mcp`, { method: "POST", headers: headers(id), body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "whoami", arguments: {} } }) }).then((r) => r.status);
    // Every other session is used after the stream started, so the streaming one is now the least recently used.
    for (const id of ids.slice(1)) {
      await new Promise((r) => setTimeout(r, 2));
      expect(await whoami(id)).toBe(200);
    }
    ids.push(await open());
    // Over the cap: the idle session used longest ago (the second) goes, not the one with its stream still open.
    expect(await whoami(ids[1])).toBe(404);
    expect(await whoami(ids[0])).toBe(200);
    abort.abort();
  });

  it("caps sessions in all across grants, and never closes one with a tool call under way", async () => {
    // A server of its own with a total cap of 3, so this needs only a few sessions.
    const small = createServer();
    await new Promise<void>((r) => small.listen(0, r));
    const own = `http://localhost:${(small.address() as { port: number }).port}`;
    const registry = new GrantTokenRegistry();
    small.on("request", createApp({ ...config, MCP_SERVER_HOST: own, serverOrigins: [own] }, createMemoryStore(), { sessionCaps: { perGrant: 10, total: 3 }, tokenRegistry: registry }));
    const saved = base;
    base = own; // login() and exchange() talk to `base`
    try {
      const reg = await json(await fetch(`${base}/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: ["http://localhost:9999/cb"], token_endpoint_auth_method: "none" }) }));
      const tokenOf = async () => {
        const { code, verifier } = await login(reg.client_id);
        return (await json(await exchange(reg.client_id, code, verifier))).access_token as string;
      };
      const [a, b] = [await tokenOf(), await tokenOf()]; // two grants, each well within its own cap
      const post = (token: string, body: unknown, session?: string) =>
        fetch(`${base}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}`, ...(session ? { "mcp-session-id": session } : {}) },
          body: JSON.stringify(body),
        });
      const initialize = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } };
      const open = async (token: string) => {
        const res = await post(token, initialize);
        await res.body?.cancel();
        await new Promise((r) => setTimeout(r, 2));
        return { status: res.status, id: res.headers.get("mcp-session-id")! };
      };
      const tool = (token: string, session: string, name = "whoami") => post(token, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: {} } }, session).then((r) => r.status);

      // A first request that is not an initialize makes no session; the token holder it acquired is let go again.
      const lone = await tokenOf();
      const stray = await post(lone, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "whoami", arguments: {} } });
      expect(stray.status).toBe(400);
      await stray.body?.cancel();
      await new Promise((r) => setTimeout(r, 20));
      expect((registry as unknown as { entries: Map<string, unknown> }).entries.size).toBe(0);

      const a1 = (await open(a)).id;
      const a2 = (await open(a)).id;
      const b1 = (await open(b)).id;
      const b2 = (await open(b)).id; // the fourth: over the total, so the oldest session of any grant goes
      expect(await tool(a, a1)).toBe(404);
      expect([await tool(a, a2), await tool(b, b1), await tool(b, b2)]).toEqual([200, 200, 200]);

      // Every live session now has a tool call under way: none is closed for a new one, which is refused instead.
      let release!: () => void;
      apiGate = new Promise<void>((r) => (release = r));
      const running = [tool(a, a2, "list_projects"), tool(b, b1, "list_projects"), tool(b, b2, "list_projects")];
      await new Promise((r) => setTimeout(r, 50));
      const refused = await post(a, initialize);
      expect(refused.status).toBe(503);
      expect(refused.headers.get("retry-after")).toBe("5");
      release();
      apiGate = undefined;
      expect(await Promise.all(running)).toEqual([200, 200, 200]);
      expect((await open(a)).status).toBe(200); // once they finish, there is room again

      // A burst of initializes ends within the cap. (This does not force the race that pending reservations close, where
      // initializes are admitted faster than they finish: here each finishes, and becomes closable, almost at once.)
      const burst = await Promise.all(Array.from({ length: 6 }, () => post(b, initialize)));
      const admitted = burst.filter((r) => r.status === 200).map((r) => r.headers.get("mcp-session-id")!);
      expect(burst.map((r) => r.status).every((s) => s === 200 || s === 503)).toBe(true);
      await Promise.all(burst.map((r) => r.body?.cancel()));
      const all = [a2, b1, b2, ...admitted];
      const alive = (await Promise.all(all.map((id) => tool(id === a2 ? a : b, id).catch(() => 0)))).filter((st) => st === 200);
      expect(alive.length).toBeLessThanOrEqual(3);
    } finally {
      base = saved;
      apiGate = undefined;
      await new Promise((r) => small.close(r));
    }
  });

  it("rotates refresh tokens, and a chain of rotations keeps working", async () => {
    const res = await refreshWith(clientId, refreshToken);
    expect(res.status).toBe(200);
    const tokens = await json(res);
    expect(tokens.refresh_token).not.toBe(refreshToken);
    expect(tokens.access_token).not.toBe(accessToken);
    const again = await refreshWith(clientId, tokens.refresh_token);
    expect(again.status).toBe(200);
    const latest = await json(again);
    accessToken = latest.access_token;
    refreshToken = latest.refresh_token;
    // The used ones are kept, marked, so a replay is told apart from garbage, below.
  });

  it("revokes the grant when a used refresh token is replayed, including its successor", async () => {
    const rotated = await json(await refreshWith(clientId, refreshToken));
    expect(rotated.refresh_token).toBeTruthy();

    const replay = await refreshWith(clientId, refreshToken);
    expect(replay.status).toBe(400);
    expect(await json(replay)).toMatchObject({ error: "invalid_grant", error_description: expect.stringMatching(/reuse detected/) });

    // The successor is dead, and so is every access token on the grant.
    expect((await refreshWith(clientId, rotated.refresh_token)).status).toBe(400);
    const mcp = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${rotated.access_token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } }),
    });
    expect(mcp.status).toBe(401);
    // A token that never existed is still just invalid, not a replay.
    expect((await json(await refreshWith(clientId, "never-issued"))).error_description).not.toMatch(/reuse/);
  });

  it("revokes the grant when a refresh token is revoked, and still spots a replay of it", async () => {
    const { code, verifier } = await login(clientId);
    const t0 = await json(await exchange(clientId, code, verifier));
    const t1 = await json(await refreshWith(clientId, t0.refresh_token));
    expect(t1.refresh_token).toBeTruthy();
    // A thief who rotated T0 into T1 revokes T0 to hide the rotation: that ends the whole authorization instead.
    const revoke = await fetch(`${base}/revoke`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: clientId, token: t0.refresh_token }),
    });
    expect(revoke.status).toBe(200);
    expect((await refreshWith(clientId, t1.refresh_token)).status).toBe(400);
    expect((await json(await refreshWith(clientId, t0.refresh_token))).error_description).toMatch(/reuse detected/);
  });

  it("issues a successor to exactly one of two concurrent uses of a refresh token, then revokes the grant", async () => {
    const { code, verifier } = await login(clientId);
    const fresh = await json(await exchange(clientId, code, verifier));
    const results = await Promise.all([refreshWith(clientId, fresh.refresh_token), refreshWith(clientId, fresh.refresh_token)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 400]);
    // Two uses at once is still a replay: the winner's successor cannot be used either.
    const winner = await json(results.find((r) => r.status === 200)!);
    expect((await refreshWith(clientId, winner.refresh_token)).status).toBe(400);
  });
});

/** Streamable HTTP answers a tools/call with either JSON or one SSE event; return the first text content. */
async function parseResult(res: Response): Promise<any> {
  expect(res.status).toBe(200);
  const text = await res.text();
  const json = res.headers.get("content-type")?.includes("text/event-stream")
    ? text.split("\n").filter((l) => l.startsWith("data:")).map((l) => JSON.parse(l.slice(5)))[0]
    : JSON.parse(text);
  const content = json.result.content[0].text;
  try {
    return JSON.parse(content);
  } catch {
    return content;
  }
}

/** POST a JSON-RPC message to /mcp on `at` with a bearer token. */
const mcpPost = (at: string, token: string, body: unknown) =>
  fetch(`${at}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
const INITIALIZE = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } };
const initResult = async (res: Response): Promise<any> => {
  const text = await res.text();
  const line = res.headers.get("content-type")?.includes("text/event-stream") ? text.split("\n").find((l) => l.startsWith("data:"))!.slice(5) : text;
  return JSON.parse(line).result;
};

/** A request with any Host header (fetch will not send one that differs from the URL). */
const withHost = (path: string, host: string): Promise<{ status: number; body: string }> =>
  new Promise((resolve, reject) => {
    const req = httpRequest(`${base}${path}`, { headers: { host } }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode!, body }));
    });
    req.on("error", reject);
    req.end();
  });

describe("more than one host", () => {
  let clientId: string;

  it("publishes each origin's own metadata, with no redirect between them", async () => {
    for (const at of [base, alt]) {
      const as = await fetch(`${at}/.well-known/oauth-authorization-server`, noRedirect);
      expect(as.status).toBe(200);
      expect(await json(as)).toMatchObject({ issuer: `${at}/`, authorization_endpoint: `${at}/authorize`, token_endpoint: `${at}/token`, registration_endpoint: `${at}/register` });
      const rs = await json(await fetch(`${at}/.well-known/oauth-protected-resource/mcp`, noRedirect));
      expect(rs).toMatchObject({ resource: `${at}/mcp`, authorization_servers: [`${at}/`] });
      const unauth = await mcpPost(at, "nope", INITIALIZE);
      expect(unauth.headers.get("www-authenticate")).toContain(`resource_metadata="${at}/.well-known/oauth-protected-resource/mcp"`);
    }
  });

  it("refuses a host it does not serve, and answers /healthz on any", async () => {
    for (const host of ["mcp.evil.example", "localhost:1", "user@localhost", "localhost.:1"]) {
      const res = await withHost("/.well-known/oauth-authorization-server", host);
      expect(res.status, host).toBe(421);
      expect(res.body).not.toContain("issuer");
    }
    expect((await withHost("/mcp", "mcp.evil.example")).status).toBe(421);
    expect(await withHost("/healthz", "mcp.evil.example")).toEqual({ status: 200, body: "ok" });
    // Case does not matter; a trailing dot does (the consent form and the resource would not match it later).
    const port = new URL(base).port;
    expect((await withHost("/.well-known/oauth-authorization-server", `LOCALHOST:${port}`)).status).toBe(200);
    expect((await withHost("/.well-known/oauth-authorization-server", `localhost.:${port}`)).status).toBe(421);
  });

  it("counts a client's requests on every origin against one rate limit", async () => {
    // Both from the one client address, to base's address, naming each origin's host.
    const register = (host: string): Promise<number> =>
      new Promise((resolve, reject) => {
        const req = httpRequest(`${base}/register`, { method: "POST", headers: { host, "content-type": "application/json" } }, (res) => {
          res.resume();
          expect(res.statusCode).toBe(201);
          resolve(Number(res.headers["ratelimit-remaining"]));
        });
        req.on("error", reject);
        req.end(JSON.stringify({ redirect_uris: ["http://localhost:9999/cb"], token_endpoint_auth_method: "none", client_name: "count" }));
      });
    const first = await register(new URL(base).host);
    expect(await register(new URL(alt).host)).toBe(first - 1);
  });

  it("gives a rate-limited answer the CORS header a browser client needs to read it", async () => {
    let last: Response | undefined;
    // /revoke allows 50 per address in 15 minutes; nothing later in this file revokes.
    for (let i = 0; i < 60 && last?.status !== 429; i++) last = await fetch(`${base}/revoke`, { method: "POST", headers: { origin: "https://app.example" } });
    expect(last!.status).toBe(429);
    expect(last!.headers.get("access-control-allow-origin")).toBe("*");
  });

  it("runs a whole login on the second origin, bound to it", async () => {
    const reg = await fetch(`${alt}/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ redirect_uris: ["http://localhost:9999/cb"], token_endpoint_auth_method: "none", client_name: "alt" }),
    });
    expect(reg.status).toBe(201);
    clientId = (await json(reg)).client_id;

    // Auth0 sends the user back to the origin the login started on.
    const challenge = b64url(createHash("sha256").update("a".repeat(48)).digest());
    const { loginId, cookie } = await openAuthorize(authorizeUrl(clientId, challenge, undefined, { resource: `${alt}/mcp` }, alt));
    const toAuth0 = new URL((await consent(loginId, "allow", cookie, {}, alt)).headers.get("location")!);
    expect(toAuth0.searchParams.get("redirect_uri")).toBe(`${alt}/callback`);
    const calls = auth0Calls.length;
    const { code, verifier } = await login(clientId, undefined, alt);
    expect(auth0Calls[calls].get("redirect_uri")).toBe(`${alt}/callback`);

    // Its code is no good on the other origin (and trying does not spend it)…
    const elsewhere = await exchange(clientId, code, verifier, undefined, base);
    expect(elsewhere.status).toBe(400);
    expect((await json(elsewhere)).error).toBe("invalid_grant");
    const tokens = await json(await exchange(clientId, code, verifier, undefined, alt));
    expect(tokens.access_token).toBeTruthy();

    // …nor its access token…
    const session = await mcpPost(alt, tokens.access_token, INITIALIZE);
    expect(session.status).toBe(200);
    expect((await initResult(session)).serverInfo.icons[0].src).toBe(`${alt}/icon.png`);
    expect((await mcpPost(base, tokens.access_token, INITIALIZE)).status).toBe(401);

    // …nor its refresh token, which still works where it was issued.
    const crossRefresh = await refreshWith(clientId, tokens.refresh_token, base);
    expect(crossRefresh.status).toBe(400);
    expect((await json(crossRefresh)).error).toBe("invalid_grant");
    const refreshed = await refreshWith(clientId, tokens.refresh_token, alt);
    expect(refreshed.status).toBe(200);
    const successor = await json(refreshed);
    expect((await mcpPost(alt, successor.access_token, INITIALIZE)).status).toBe(200);

    // A replay of the spent refresh token is a replay on any origin: it revokes the grant, successors included.
    expect((await refreshWith(clientId, tokens.refresh_token, base)).status).toBe(400);
    expect((await mcpPost(alt, successor.access_token, INITIALIZE)).status).toBe(401);
    expect((await refreshWith(clientId, successor.refresh_token, alt)).status).toBe(400);
  });

  it("refuses the other origin as the resource", async () => {
    const challenge = b64url(createHash("sha256").update("r".repeat(48)).digest());
    const res = await fetch(authorizeUrl(clientId, challenge, undefined, { resource: `${base}/mcp` }, alt), noRedirect);
    expect(res.status).toBe(302);
    expect(new URL(res.headers.get("location")!).searchParams.get("error")).toBe("invalid_target");
  });

  it("only takes the consent answer and Auth0's return on the origin the login started on", async () => {
    const challenge = b64url(createHash("sha256").update("o".repeat(48)).digest());
    const { loginId, cookie } = await openAuthorize(authorizeUrl(clientId, challenge));
    const wrong = await consent(loginId, "allow", cookie, {}, alt);
    expect(wrong.status).toBe(400);
    expect(await wrong.text()).toMatch(/different address/);
    // Not spent: answered on its own origin, it goes on to Auth0, whose return is likewise refused elsewhere.
    const state = new URL((await consent(loginId, "allow", cookie)).headers.get("location")!).searchParams.get("state")!;
    const back = await fetch(`${alt}/callback?code=auth0-code&state=${state}`, { ...noRedirect, headers: { cookie } });
    expect(back.status).toBe(400);
  });

  it("keeps records stored before there was a second origin working on the canonical one only", async () => {
    // As written by the previous release: no origin on the grant or the tokens.
    const { code, verifier } = await login(clientId);
    const tokens = await json(await exchange(clientId, code, verifier));
    for (const t of [tokens.access_token, tokens.refresh_token]) {
      const rec = (await store.tokens.get(hashToken(t)))!;
      expect(rec.origin).toBe(base);
      delete rec.origin;
      await store.tokens.put(hashToken(t), rec);
    }

    expect((await mcpPost(base, tokens.access_token, INITIALIZE)).status).toBe(200);
    expect((await mcpPost(alt, tokens.access_token, INITIALIZE)).status).toBe(401);
    expect((await refreshWith(clientId, tokens.refresh_token, alt)).status).toBe(400);
    const refreshed = await refreshWith(clientId, tokens.refresh_token, base);
    expect(refreshed.status).toBe(200);
    // Its successors carry the origin from now on.
    expect((await store.tokens.get(hashToken((await json(refreshed)).refresh_token)))!.origin).toBe(base);
  });
});
