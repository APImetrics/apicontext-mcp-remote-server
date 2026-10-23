import type { Response } from "express";
import type { AuthorizationParams, OAuthServerProvider } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { InvalidGrantError, InvalidRequestError, InvalidTargetError, InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { OAuthClientInformationFull, OAuthTokenRevocationRequest, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import type { Env, Props } from "../types";
import type { GrantRecord, Store } from "../store/types";
import { buildAuthorizeUrl, exchangeCode, fetchUserInfo } from "./auth0";
import { PropsCipher, hashToken, randomToken } from "./crypto";
import { pkceChallenge } from "./pkce";

export const ACCESS_TOKEN_TTL_S = 60 * 60;
export const REFRESH_TOKEN_TTL_S = 30 * 24 * 60 * 60;
const AUTH_CODE_TTL_S = 5 * 60;
const PENDING_LOGIN_TTL_S = 5 * 60;
const CLIENT_SECRET_TTL_S = 30 * 24 * 60 * 60;

/**
 * This server is the OAuth 2.1 authorization server for MCP clients (dynamic
 * registration, PKCE, opaque tokens) and delegates the actual login to Auth0.
 * The MCP SDK's router owns the endpoints and the protocol checks; this class
 * owns what is remembered, in `store`, and how (tokens hashed, props encrypted).
 *
 *   /authorize → authorize(): park the client's request, send the user to Auth0
 *   /callback  → completeLogin(): swap the Auth0 code for tokens, make the grant, send the client a code
 *   /token     → exchangeAuthorizationCode() / exchangeRefreshToken()
 *   /mcp       → verifyAccessToken()
 */
export class ApimOAuthProvider implements OAuthServerProvider {
  readonly clientsStore: OAuthRegisteredClientsStore;
  private readonly cipher: PropsCipher;

  constructor(
    private readonly env: Env,
    private readonly store: Store,
  ) {
    this.cipher = new PropsCipher(env.GRANT_ENCRYPTION_KEY);
    this.clientsStore = {
      getClient: (id) => store.clients.get(id),
      registerClient: async (client) => {
        // The SDK generated client_id, client_id_issued_at and (for confidential clients) the secret already.
        // A public client's registration starts with the same lifetime as a grant and is extended whenever it
        // is issued tokens (issueTokens), so it never expires while a grant of its is still in use.
        const full = client as OAuthClientInformationFull;
        const expiresAt = full.client_secret_expires_at
          ? full.client_secret_expires_at * 1000
          : full.client_secret
            ? 0
            : Date.now() + CLIENT_SECRET_TTL_S * 1000;
        await store.clients.put(full, expiresAt);
        return full;
      },
    };
  }

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    this.checkResource(params.resource);
    const state = randomToken();
    const codeVerifier = randomToken(64);
    await this.store.pendingLogins.put(state, {
      clientId: client.client_id,
      redirectUri: params.redirectUri,
      codeChallenge: params.codeChallenge,
      scopes: params.scopes ?? [],
      state: params.state,
      resource: params.resource?.href,
      codeVerifier,
      expiresAt: Date.now() + PENDING_LOGIN_TTL_S * 1000,
    });
    res.redirect(
      302,
      buildAuthorizeUrl(this.env, { state, redirectUri: this.callbackUrl, codeChallenge: await pkceChallenge(codeVerifier) }),
    );
  }

  /** Auth0 has sent the user back: finish the login and return where to send the MCP client. */
  async completeLogin(state: string, auth0Code: string): Promise<string> {
    const pending = await this.store.pendingLogins.get(state);
    if (!pending) throw new LoginError("Login session expired — please try again");
    await this.store.pendingLogins.delete(state);

    const tokens = await exchangeCode(this.env, { code: auth0Code, redirectUri: this.callbackUrl, codeVerifier: pending.codeVerifier });
    const user = await fetchUserInfo(this.env, tokens.access_token);
    const props: Props = {
      userId: user.sub,
      email: user.email,
      name: user.name,
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      expiresAt: Date.now() + tokens.expires_in * 1000,
    };

    const grantId = randomToken(16);
    const now = Date.now();
    await this.store.grants.put(grantId, {
      clientId: pending.clientId,
      userId: user.sub,
      scopes: pending.scopes,
      encryptedProps: await this.cipher.encrypt(props),
      state: {},
      createdAt: now,
      expiresAt: now + REFRESH_TOKEN_TTL_S * 1000,
    });

    const code = randomToken();
    await this.store.authCodes.put(hashToken(code), {
      clientId: pending.clientId,
      grantId,
      codeChallenge: pending.codeChallenge,
      redirectUri: pending.redirectUri,
      resource: pending.resource,
      expiresAt: now + AUTH_CODE_TTL_S * 1000,
    });

    const redirect = new URL(pending.redirectUri);
    redirect.searchParams.set("code", code);
    if (pending.state) redirect.searchParams.set("state", pending.state);
    return redirect.href;
  }

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, code: string): Promise<string> {
    const rec = await this.store.authCodes.get(hashToken(code));
    if (!rec || rec.clientId !== client.client_id) throw new InvalidGrantError("Invalid authorization code");
    return rec.codeChallenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    code: string,
    _codeVerifier?: string,
    redirectUri?: string,
    resource?: URL,
  ): Promise<OAuthTokens> {
    // The checks run on a plain read, so a malformed request fails without spending the code. The consume that
    // follows is what makes the code single-use: of concurrent exchanges, exactly one gets tokens.
    const key = hashToken(code);
    const peek = await this.store.authCodes.get(key);
    if (!peek || peek.clientId !== client.client_id) throw new InvalidGrantError("Invalid authorization code");
    if (redirectUri !== undefined && redirectUri !== peek.redirectUri) throw new InvalidGrantError("redirect_uri does not match");
    this.checkResource(resource);
    if (peek.resource !== undefined && resource !== undefined && peek.resource !== resource.href) {
      throw new InvalidTargetError("resource does not match the authorization request");
    }
    const rec = await this.store.authCodes.consume(key);
    if (!rec || rec.clientId !== client.client_id) throw new InvalidGrantError("Invalid authorization code");
    const grant = await this.store.grants.get(rec.grantId);
    if (!grant) throw new InvalidGrantError("Grant no longer exists");
    return this.issueTokens(client, grant, rec.grantId, grant.scopes, rec.resource);
  }

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    scopes?: string[],
    resource?: URL,
  ): Promise<OAuthTokens> {
    // As in exchangeAuthorizationCode: validate on a read, then consume. Rotation means the old refresh token is
    // gone before the new pair exists, and a concurrent second use of it gets invalid_grant rather than a second pair.
    const key = hashToken(refreshToken);
    const peek = await this.store.tokens.get(key);
    if (!peek || peek.kind !== "refresh" || peek.clientId !== client.client_id) throw new InvalidGrantError("Invalid refresh token");
    const grant = await this.store.grants.get(peek.grantId);
    if (!grant) throw new InvalidGrantError("Grant no longer exists");
    if (scopes?.some((s) => !grant.scopes.includes(s))) throw new InvalidRequestError("Requested scope exceeds the grant");
    this.checkResource(resource);
    const rec = await this.store.tokens.consume(key);
    if (!rec || rec.kind !== "refresh" || rec.clientId !== client.client_id) throw new InvalidGrantError("Invalid refresh token");
    const grantExpiresAt = Date.now() + REFRESH_TOKEN_TTL_S * 1000;
    await this.store.grants.update(rec.grantId, { expiresAt: grantExpiresAt });
    return this.issueTokens(client, { ...grant, expiresAt: grantExpiresAt }, rec.grantId, scopes ?? rec.scopes, rec.resource);
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const rec = await this.store.tokens.get(hashToken(token));
    if (!rec || rec.kind !== "access") throw new InvalidTokenError("Invalid or expired access token");
    return {
      token,
      clientId: rec.clientId,
      scopes: rec.scopes,
      expiresAt: Math.floor(rec.expiresAt / 1000),
      resource: rec.resource ? new URL(rec.resource) : undefined,
      extra: { grantId: rec.grantId },
    };
  }

  async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    const key = hashToken(request.token);
    const rec = await this.store.tokens.get(key);
    if (rec && rec.clientId === client.client_id) await this.store.tokens.delete(key);
  }

  // ---- what MCP sessions need from a grant ----

  async loadGrant(grantId: string): Promise<{ grant: GrantRecord; props: Props } | undefined> {
    const grant = await this.store.grants.get(grantId);
    if (!grant) return undefined;
    return { grant, props: await this.cipher.decrypt<Props>(grant.encryptedProps) };
  }

  async saveProps(grantId: string, props: Props): Promise<void> {
    await this.store.grants.update(grantId, { encryptedProps: await this.cipher.encrypt(props) });
  }

  async saveState(grantId: string, state: GrantRecord["state"]): Promise<void> {
    await this.store.grants.update(grantId, { state });
  }

  // ---- internals ----

  private get callbackUrl(): string {
    return `${this.env.MCP_SERVER_HOST}/callback`;
  }

  /** RFC 8707: a client that names a resource must name this server. */
  private checkResource(resource: URL | undefined): void {
    if (resource === undefined) return;
    const expected = new URL("/mcp", this.env.MCP_SERVER_HOST);
    if (resource.origin !== expected.origin || resource.pathname.replace(/\/$/, "") !== expected.pathname) {
      throw new InvalidTargetError(`Unknown resource ${resource.href}; this server is ${expected.href}`);
    }
  }

  private async issueTokens(
    client: OAuthClientInformationFull,
    grant: GrantRecord,
    grantId: string,
    scopes: string[],
    resource?: string,
  ): Promise<OAuthTokens> {
    const now = Date.now();
    const accessToken = randomToken();
    const refreshToken = randomToken();
    await this.store.tokens.put(hashToken(accessToken), {
      kind: "access",
      clientId: grant.clientId,
      grantId,
      scopes,
      resource,
      expiresAt: Math.min(now + ACCESS_TOKEN_TTL_S * 1000, grant.expiresAt),
    });
    await this.store.tokens.put(hashToken(refreshToken), {
      kind: "refresh",
      clientId: grant.clientId,
      grantId,
      scopes,
      resource,
      expiresAt: grant.expiresAt,
    });
    // A public client has no secret to expire, so its registration lives as long as its newest grant; otherwise a
    // connection in steady use would lose its client_id after 30 days and fail at /token with a valid refresh token.
    if (!client.client_secret) await this.store.clients.put(client, grant.expiresAt);
    return {
      access_token: accessToken,
      token_type: "bearer",
      expires_in: ACCESS_TOKEN_TTL_S,
      refresh_token: refreshToken,
      ...(scopes.length ? { scope: scopes.join(" ") } : {}),
    };
  }
}

/** A login that cannot continue; shown to the person in the browser. */
export class LoginError extends Error {}
