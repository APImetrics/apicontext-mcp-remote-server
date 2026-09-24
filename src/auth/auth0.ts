import type { Env } from "../types";

/** Auth0 token endpoint response (subset we use). */
interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  id_token?: string;
  token_type: string;
  expires_in: number;
  scope?: string;
}

export interface Auth0UserInfo {
  sub: string;
  email?: string;
  name?: string;
  [key: string]: unknown;
}

const SCOPES = "openid profile email offline_access";

/**
 * Build the Auth0 Universal Login URL. `audience` makes Auth0 mint a JWT the
 * APImetrics API accepts; `offline_access` yields a refresh token so sessions
 * persist. `state` round-trips our internal OAuth request; `redirect_uri` is
 * this Worker's /callback. We add PKCE for defence in depth.
 */
export function buildAuthorizeUrl(
  env: Env,
  opts: { state: string; redirectUri: string; codeChallenge: string },
): string {
  const u = new URL(`https://${env.AUTH0_DOMAIN}/authorize`);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("client_id", env.AUTH0_CLIENT_ID);
  u.searchParams.set("audience", env.AUTH0_AUDIENCE);
  u.searchParams.set("scope", SCOPES);
  u.searchParams.set("redirect_uri", opts.redirectUri);
  u.searchParams.set("state", opts.state);
  u.searchParams.set("code_challenge", opts.codeChallenge);
  u.searchParams.set("code_challenge_method", "S256");
  return u.toString();
}

/** Exchange an authorization code for tokens (PKCE + confidential client). */
export async function exchangeCode(
  env: Env,
  opts: { code: string; redirectUri: string; codeVerifier: string },
): Promise<TokenResponse> {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: env.AUTH0_CLIENT_ID,
    client_secret: env.AUTH0_CLIENT_SECRET,
    code: opts.code,
    redirect_uri: opts.redirectUri,
    code_verifier: opts.codeVerifier,
  });
  return postToken(env, body);
}

/** Exchange a refresh token for a fresh access token. */
export async function refreshTokens(env: Env, refreshToken: string): Promise<TokenResponse> {
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    client_id: env.AUTH0_CLIENT_ID,
    client_secret: env.AUTH0_CLIENT_SECRET,
    refresh_token: refreshToken,
  });
  return postToken(env, body);
}

async function postToken(env: Env, body: URLSearchParams): Promise<TokenResponse> {
  const res = await fetch(`https://${env.AUTH0_DOMAIN}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Auth0 token request failed (${res.status}): ${text}`);
  }
  return (await res.json()) as TokenResponse;
}

export async function fetchUserInfo(env: Env, accessToken: string): Promise<Auth0UserInfo> {
  const res = await fetch(`https://${env.AUTH0_DOMAIN}/userinfo`, {
    headers: { authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) {
    throw new Error(`Auth0 /userinfo failed (${res.status})`);
  }
  return (await res.json()) as Auth0UserInfo;
}
