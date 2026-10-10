import { Hono } from "hono";
import type { AuthRequest } from "@cloudflare/workers-oauth-provider";
import type { Env, Props } from "../types";
import { buildAuthorizeUrl, exchangeCode, fetchUserInfo } from "./auth0";
import { pkceChallenge, randomToken } from "./pkce";

/**
 * Handles the MCP-facing OAuth endpoints that are NOT the API route:
 *   GET /authorize  → redirect to Auth0 Universal Login (the consent screen)
 *   GET /callback   → exchange the Auth0 code, then complete the MCP grant
 *
 * The OAuth provider (env.OAUTH_PROVIDER) is the authorization server for MCP
 * clients; Auth0 is the upstream identity provider. Upstream tokens end up in
 * the grant `props`, encrypted at rest — clients only ever get our own token.
 */
export const authApp = new Hono<{ Bindings: Env }>();

// Transient state stored in KV between /authorize and /callback (60s TTL).
interface PendingLogin {
  oauthReq: AuthRequest;
  codeVerifier: string;
}
const PENDING_PREFIX = "login:";
const PENDING_TTL_SECONDS = 300;

function callbackUrl(env: Env): string {
  return `${env.MCP_SERVER_HOST}/callback`;
}

authApp.get("/authorize", async (c) => {
  const env = c.env;
  const oauthReq = await env.OAUTH_PROVIDER.parseAuthRequest(c.req.raw);
  if (!oauthReq.clientId) {
    return c.text("Invalid authorization request: missing client_id", 400);
  }

  const state = randomToken();
  const codeVerifier = randomToken(64);
  const pending: PendingLogin = { oauthReq, codeVerifier };
  await env.OAUTH_KV.put(PENDING_PREFIX + state, JSON.stringify(pending), {
    expirationTtl: PENDING_TTL_SECONDS,
  });

  const redirect = buildAuthorizeUrl(env, {
    state,
    redirectUri: callbackUrl(env),
    codeChallenge: await pkceChallenge(codeVerifier),
  });
  return c.redirect(redirect);
});

authApp.get("/callback", async (c) => {
  const env = c.env;
  const url = new URL(c.req.url);
  const error = url.searchParams.get("error");
  if (error) {
    const desc = url.searchParams.get("error_description") ?? "";
    return c.text(`Login failed: ${error} ${desc}`, 400);
  }

  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  if (!code || !state) return c.text("Missing code or state", 400);

  const raw = await env.OAUTH_KV.get(PENDING_PREFIX + state);
  if (!raw) return c.text("Login session expired — please try again", 400);
  await env.OAUTH_KV.delete(PENDING_PREFIX + state);
  const pending = JSON.parse(raw) as PendingLogin;

  const tokens = await exchangeCode(env, {
    code,
    redirectUri: callbackUrl(env),
    codeVerifier: pending.codeVerifier,
  });
  const user = await fetchUserInfo(env, tokens.access_token);

  const props: Props = {
    userId: user.sub,
    email: user.email,
    name: user.name,
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    expiresAt: Date.now() + tokens.expires_in * 1000,
  };

  const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
    request: pending.oauthReq,
    userId: user.sub,
    metadata: { label: user.email ?? user.name ?? user.sub },
    scope: pending.oauthReq.scope,
    props,
  });
  return c.redirect(redirectTo);
});

// Basic landing page (helps humans who open the host directly).
authApp.get("/", (c) =>
  c.text("APIcontext MCP server (QC). Connect an MCP client to /mcp. Privacy: /privacy"),
);

// Connector icon referenced from the MCP server metadata.
authApp.get("/icon.svg", (c) =>
  c.body(ICON_SVG, 200, { "content-type": "image/svg+xml", "cache-control": "public, max-age=86400" }),
);

// Privacy notice for the connector listing. Replace with the published policy.
authApp.get("/privacy", (c) => c.html(PRIVACY_HTML));

const ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" width="256" height="256">
  <rect width="256" height="256" rx="48" fill="#0f172a"/>
  <text x="128" y="156" font-family="Inter, Helvetica, Arial, sans-serif" font-size="96" font-weight="700" fill="#38bdf8" text-anchor="middle">AC</text>
</svg>`;

const PRIVACY_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>APIcontext MCP — Privacy</title>
<style>body{font-family:system-ui,sans-serif;max-width:720px;margin:3rem auto;padding:0 1rem;line-height:1.5;color:#0f172a}</style></head>
<body><h1>APIcontext MCP server — privacy notice</h1>
<p><strong>Placeholder — replace with the published APIcontext privacy policy before listing.</strong></p>
<ul>
<li>Sign-in uses your existing APIcontext account via Auth0. The server stores an encrypted session grant (identity and access tokens) in Cloudflare KV and Durable Object storage for the lifetime of your connection.</li>
<li>Tool calls read monitoring data from your selected APIcontext project on your behalf. Request and response bodies of monitored endpoints are never returned to the AI client.</li>
<li>Structured logs record workflow, step, operation, status and timing — never credentials or payloads.</li>
<li>Contact: support@apicontext.com</li>
</ul></body></html>`;

export default authApp;
