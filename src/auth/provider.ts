import type { Request, Response } from "express";
import type { AuthorizationParams, OAuthServerProvider } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { InvalidGrantError, InvalidRequestError, InvalidTargetError, InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { OAuthClientInformationFull, OAuthTokenRevocationRequest, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import type { Env, Props } from "../types";
import type { GrantRecord, PendingLogin, Store, TokenRecord } from "../store/types";
import { buildAuthorizeUrl, exchangeCode, fetchUserInfo } from "./auth0";
import { PropsCipher, hashToken, randomToken } from "./crypto";
import { pkceChallenge } from "./pkce";
import { PENDING_LOGIN_TTL_S, clearBinding, consentPage, newBinding, readBinding, setBinding, setPageHeaders } from "./consent";
import { CIMD_CACHE_TTL_MS, fetchClientMetadataDocument, isClientIdMetadataUrl, type CimdDeps } from "./cimd";

export const ACCESS_TOKEN_TTL_S = 60 * 60;
export const REFRESH_TOKEN_TTL_S = 30 * 24 * 60 * 60;
const AUTH_CODE_TTL_S = 5 * 60;
const CLIENT_SECRET_TTL_S = 30 * 24 * 60 * 60;

/**
 * This server is the OAuth 2.1 authorization server for MCP clients (dynamic
 * registration or a client ID metadata document, PKCE, opaque tokens) and
 * delegates the actual login to Auth0.
 * The MCP SDK's router owns the endpoints and the protocol checks; this class
 * owns what is remembered, in `store`, and how (tokens hashed, props encrypted).
 *
 *   /authorize → authorize(): park the client's request, ask the user on our consent page
 *   /consent   → decideConsent(): if they agree, send them to Auth0
 *   /callback  → completeLogin(): swap the Auth0 code for tokens, make the grant, send the client a code
 * The consent decision and the callback are only accepted from the browser that
 * opened /authorize (src/auth/consent.ts).
 *   /token     → exchangeAuthorizationCode() / exchangeRefreshToken()
 *   /mcp       → verifyAccessToken()
 *
 * One provider serves one public origin (src/server.ts makes one per host the
 * server answers on). It is the issuer, the /mcp resource and the Auth0
 * redirect URI for that origin, and everything it stores carries the origin:
 * a login, code or token is only accepted back on the origin it was issued on.
 * Records from before the server had more than one origin carry none and
 * belong to the canonical one, MCP_SERVER_HOST, which is the host they were
 * issued on, so those clients keep working without signing in again.
 */
export class ApimOAuthProvider implements OAuthServerProvider {
  readonly clientsStore: OAuthRegisteredClientsStore;
  /** The public origin this provider serves (https://host, no trailing slash). */
  readonly origin: string;
  private readonly canonicalOrigin: string;
  private readonly cipher: PropsCipher;

  constructor(
    private readonly env: Env,
    private readonly store: Store,
    private readonly deps: { cimd?: CimdDeps } = {},
    origin: string = env.MCP_SERVER_HOST,
  ) {
    this.origin = new URL(origin).origin;
    this.canonicalOrigin = new URL(env.MCP_SERVER_HOST).origin;
    this.cipher = new PropsCipher(env.GRANT_ENCRYPTION_KEY);
    this.clientsStore = {
      getClient: (id) => this.getClient(id),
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

  /**
   * A client is either a dynamic registration (/register) or, when its client_id
   * is an HTTPS URL, a client ID metadata document fetched from there and kept
   * as its registration for CIMD_CACHE_TTL_MS, so a login's /authorize and
   * /token share one fetch and the document is picked up again within the hour.
   */
  private async getClient(clientId: string): Promise<OAuthClientInformationFull | undefined> {
    const known = await this.store.clients.get(clientId);
    if (known || !isClientIdMetadataUrl(clientId)) return known;
    try {
      const client = await fetchClientMetadataDocument(clientId, this.deps.cimd);
      await this.store.clients.put(client, Date.now() + CIMD_CACHE_TTL_MS);
      return client;
    } catch (e) {
      console.warn(JSON.stringify({ event: "client_metadata_rejected", clientId, message: e instanceof Error ? e.message : String(e) }));
      return undefined;
    }
  }

  /**
   * Park the client's request and ask the user, on a page of our own, whether to connect this client and send them
   * to its redirect URI (src/auth/consent.ts). Nothing goes to Auth0 until they agree (decideConsent).
   */
  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    this.checkResource(params.resource);
    const binding = newBinding();
    const loginId = randomToken();
    await this.store.pendingLogins.put(loginId, {
      clientId: client.client_id,
      redirectUri: params.redirectUri,
      codeChallenge: params.codeChallenge,
      scopes: params.scopes ?? [],
      state: params.state,
      resource: params.resource?.href,
      codeVerifier: randomToken(64),
      bindingKey: binding.key,
      browserBinding: hashToken(binding.value),
      origin: this.origin,
      expiresAt: Date.now() + PENDING_LOGIN_TTL_S * 1000,
    });
    setBinding(res, binding, this.secureCookies);
    setPageHeaders(res);
    res.status(200).type("html").send(consentPage(client, params.redirectUri, loginId));
  }

  /**
   * The user answered the consent page for login `loginId`, in the browser that sent `req`. Returns where to send
   * them: on to Auth0 if they agreed, back to the client with access_denied if not.
   *
   * Agreeing moves the login, atomically, to a new id derived from the old (approvedLoginId), which is the state
   * Auth0 returns to /callback; /callback consumes it there. Cancelling consumes the login wherever it is, so a Cancel
   * always wins: sent with an Allow, or after one (the user went back), it withdraws the approval. A repeated Allow
   * (a double click) finds the approved login and is sent to the same place. Nothing is ever written back under an
   * id once it is gone, so neither a cancelled nor a finished login can return.
   */
  async decideConsent(loginId: string, allow: boolean, req: Request, res: Response): Promise<string> {
    const approvedId = approvedLoginId(loginId);
    // The binding is checked on a read first, so an answer from the wrong browser does not spend the login. An
    // approved login is never one the page asks about, so its id is not accepted as a login id.
    const peek = await this.store.pendingLogins.get(loginId);
    if (peek && !peek.consented) {
      this.checkLoginOrigin(peek);
      this.checkBinding(peek, req);
      if (allow) {
        const approved = await this.store.pendingLogins.move(loginId, approvedId, { consented: true });
        if (approved) return this.auth0Url(approvedId, approved);
      } else {
        const pending = await this.store.pendingLogins.consume(loginId);
        if (pending) return this.decline(pending, res);
      }
    }
    // Answered already (or a concurrent answer got there first).
    const approved = await this.store.pendingLogins.get(approvedId);
    if (approved?.consented) {
      this.checkLoginOrigin(approved);
      this.checkBinding(approved, req);
      if (allow) return this.auth0Url(approvedId, approved);
      const withdrawn = await this.store.pendingLogins.consume(approvedId);
      if (withdrawn) return this.decline(withdrawn, res);
    }
    throw new LoginError("This sign-in has expired or was already answered. Start connecting again from your application.");
  }

  /** Auth0 has sent the user back, in the browser that sent `req`: finish the login and return where to send the MCP client. */
  async completeLogin(state: string, auth0Code: string, req: Request, res: Response): Promise<string> {
    const pending = await this.finishAtCallback(state, req, res);
    if (!pending.consented) throw new LoginError("This sign-in was not approved. Start connecting again from your application.");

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
      origin: this.origin,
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
      origin: this.origin,
      expiresAt: now + AUTH_CODE_TTL_S * 1000,
    });

    const redirect = new URL(pending.redirectUri);
    redirect.searchParams.set("code", code);
    if (pending.state) redirect.searchParams.set("state", pending.state);
    return redirect.href;
  }

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, code: string): Promise<string> {
    const rec = await this.store.authCodes.get(hashToken(code));
    if (!rec || rec.clientId !== client.client_id || !this.issuedHere(rec)) throw new InvalidGrantError("Invalid authorization code");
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
    if (!peek || peek.clientId !== client.client_id || !this.issuedHere(peek)) throw new InvalidGrantError("Invalid authorization code");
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
    // As in exchangeAuthorizationCode: validate on a read, then claim. A refresh token is used once; the record
    // stays, marked used, so a second use is recognised as a replay: either the token was stolen and the thief
    // got in first, or the legitimate client is now behind a thief. Either way nothing issued on this grant can
    // be trusted, so the grant is revoked (OAuth 2.1 refresh token rotation) and the user signs in again.
    const key = hashToken(refreshToken);
    const peek = await this.store.tokens.get(key);
    if (!peek || peek.kind !== "refresh" || peek.clientId !== client.client_id) throw new InvalidGrantError("Invalid refresh token");
    if (peek.usedAt !== undefined) throw await this.revokeOnReplay(peek);
    // A refresh token is only good on the origin that issued it (the replay check above applies on any origin).
    if (!this.issuedHere(peek)) throw new InvalidGrantError("Invalid refresh token");
    const grant = await this.store.grants.get(peek.grantId);
    if (!grant) throw new InvalidGrantError("Grant no longer exists");
    if (scopes?.some((s) => !grant.scopes.includes(s))) throw new InvalidRequestError("Requested scope exceeds the grant");
    this.checkResource(resource);
    const claimed = await this.store.tokens.claim(key);
    if (!claimed || claimed.value.clientId !== client.client_id) throw new InvalidGrantError("Invalid refresh token");
    if (!claimed.first) throw await this.revokeOnReplay(claimed.value);
    const rec = claimed.value;
    const grantExpiresAt = Date.now() + REFRESH_TOKEN_TTL_S * 1000;
    await this.store.grants.update(rec.grantId, { expiresAt: grantExpiresAt });
    return this.issueTokens(client, { ...grant, expiresAt: grantExpiresAt }, rec.grantId, scopes ?? rec.scopes, rec.resource);
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const rec = await this.store.tokens.get(hashToken(token));
    // A token from another of this server's origins is as unknown here as one never issued.
    if (!rec || rec.kind !== "access" || !this.issuedHere(rec)) throw new InvalidTokenError("Invalid or expired access token");
    // The grant is what gets revoked (replay detection, or by hand), so a live token needs a live grant.
    if (!(await this.store.grants.get(rec.grantId))) throw new InvalidTokenError("The authorization was revoked; sign in again");
    return {
      token,
      clientId: rec.clientId,
      scopes: rec.scopes,
      expiresAt: Math.floor(rec.expiresAt / 1000),
      resource: rec.resource ? new URL(rec.resource) : undefined,
      extra: { grantId: rec.grantId },
    };
  }

  /**
   * RFC 7009. Revoking a refresh token ends the authorization it belongs to:
   * the grant goes, and with it every access token and successor refresh
   * token. The token record itself stays (if used, with its replay marker)
   * so that a later replay of it is still recognised as one. Revoking an
   * access token removes just that token.
   */
  async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    const key = hashToken(request.token);
    const rec = await this.store.tokens.get(key);
    if (!rec || rec.clientId !== client.client_id || !this.issuedHere(rec)) return;
    if (rec.kind === "refresh") await this.store.grants.delete(rec.grantId);
    else await this.store.tokens.delete(key);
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

  // ---- the browser a login belongs to ----

  /** Served over HTTPS (always, when hosted): the cookie is then Secure and __Host- prefixed. */
  private get secureCookies(): boolean {
    return this.origin.startsWith("https://");
  }

  /** Whether a stored record was issued on this provider's origin; one with none predates multiple origins (see the class). */
  private issuedHere(rec: { origin?: string }): boolean {
    return (rec.origin ?? this.canonicalOrigin) === this.origin;
  }

  /**
   * A login is answered and finished on the origin it started on. Its cookie is host-only, so another origin would
   * fail the binding check anyway; this says so plainly, and does not rely on the cookie for it.
   */
  private checkLoginOrigin(pending: PendingLogin): void {
    if (!this.issuedHere(pending)) throw new LoginError("This sign-in was started on a different address. Start connecting again from your application.");
  }

  /** The request must carry the login's own binding cookie (src/auth/consent.ts). */
  private checkBinding(pending: PendingLogin, req: Request): void {
    const binding = pending.bindingKey ? readBinding(req, pending.bindingKey, this.secureCookies) : undefined;
    if (!binding || hashToken(binding) !== pending.browserBinding) {
      throw new LoginError(
        "This sign-in was started in a different browser, so it cannot be finished here. If you are connecting an " +
          "application, start again from it; if someone sent you this link, close this page.",
      );
    }
  }

  /**
   * Auth0 sent the user back with an error instead of a code (they cancelled, or could not sign in): tell the client,
   * so it stops waiting, rather than leave the user on a page of ours.
   */
  async failLogin(state: string, error: string, description: string | undefined, req: Request, res: Response): Promise<string> {
    const pending = await this.finishAtCallback(state, req, res);
    const code = OAUTH_AUTHORIZE_ERRORS.has(error) ? error : "server_error";
    return errorRedirect(pending, code, description?.slice(0, 200) || `Sign-in failed: ${error}`.slice(0, 200));
  }

  /**
   * The login Auth0's return names, consumed (a callback is tried once, whatever its outcome) and checked to belong
   * to this browser, whose cookie for it is then removed.
   */
  private async finishAtCallback(state: string, req: Request, res: Response): Promise<PendingLogin> {
    const pending = await this.store.pendingLogins.consume(state);
    if (!pending) throw new LoginError("Login session expired — please try again");
    this.checkLoginOrigin(pending);
    this.checkBinding(pending, req);
    clearBinding(res, pending.bindingKey, this.secureCookies);
    return pending;
  }

  /** The user cancelled on the consent page: remove the login's cookie and tell the client access_denied. */
  private decline(pending: PendingLogin, res: Response): string {
    clearBinding(res, pending.bindingKey, this.secureCookies);
    return errorRedirect(pending, "access_denied", "The user declined to connect the application");
  }

  private async auth0Url(state: string, pending: PendingLogin): Promise<string> {
    return buildAuthorizeUrl(this.env, { state, redirectUri: this.callbackUrl, codeChallenge: await pkceChallenge(pending.codeVerifier) });
  }

  // ---- internals ----

  /** A used refresh token was presented again: revoke everything on its grant and say why. */
  private async revokeOnReplay(rec: TokenRecord): Promise<InvalidGrantError> {
    await this.store.grants.delete(rec.grantId);
    console.warn(JSON.stringify({ event: "refresh_token_replayed", grantId: rec.grantId, clientId: rec.clientId }));
    return new InvalidGrantError("Refresh token reuse detected; the authorization has been revoked. Sign in again");
  }

  /** Auth0 sends the user back to the origin the login started on; each one is an allowed callback URL there. */
  private get callbackUrl(): string {
    return `${this.origin}/callback`;
  }

  /** RFC 8707: a client that names a resource must name this origin's /mcp. */
  private checkResource(resource: URL | undefined): void {
    if (resource === undefined) return;
    const expected = new URL("/mcp", this.origin);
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
      origin: this.origin,
      expiresAt: Math.min(now + ACCESS_TOKEN_TTL_S * 1000, grant.expiresAt),
    });
    await this.store.tokens.put(hashToken(refreshToken), {
      kind: "refresh",
      clientId: grant.clientId,
      grantId,
      scopes,
      resource,
      origin: this.origin,
      expiresAt: grant.expiresAt,
    });
    // A public client has no secret to expire, so its registration lives as long as its newest grant; otherwise a
    // connection in steady use would lose its client_id after 30 days and fail at /token with a valid refresh token.
    // (A metadata document client is re-fetched instead, so its cached copy keeps its short life.)
    if (!client.client_secret && !isClientIdMetadataUrl(client.client_id)) await this.store.clients.put(client, grant.expiresAt);
    return {
      access_token: accessToken,
      token_type: "bearer",
      expires_in: ACCESS_TOKEN_TTL_S,
      refresh_token: refreshToken,
      ...(scopes.length ? { scope: scopes.join(" ") } : {}),
    };
  }
}

/** The id an approved login is kept under, and the state Auth0 returns: derived, so a later answer can find it. */
function approvedLoginId(loginId: string): string {
  return hashToken(`approved:${loginId}`);
}

/** Where to send the user so the client learns its authorization request failed with `error`. */
function errorRedirect(pending: PendingLogin, error: string, description: string): string {
  const back = new URL(pending.redirectUri);
  back.searchParams.set("error", error);
  back.searchParams.set("error_description", description);
  if (pending.state) back.searchParams.set("state", pending.state);
  return back.href;
}

/** The error codes an authorization response may carry (RFC 6749 §4.1.2.1); anything else from Auth0 is a server_error. */
const OAUTH_AUTHORIZE_ERRORS = new Set([
  "invalid_request",
  "unauthorized_client",
  "access_denied",
  "unsupported_response_type",
  "invalid_scope",
  "server_error",
  "temporarily_unavailable",
]);

/** A login that cannot continue; shown to the person in the browser. */
export class LoginError extends Error {}
