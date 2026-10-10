import type { DurableObjectNamespace, KVNamespace } from "@cloudflare/workers-types";
import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";

/** Bindings and vars available to the Worker (see wrangler.jsonc). */
export interface Env {
  OAUTH_PROVIDER: OAuthHelpers;
  OAUTH_KV: KVNamespace;
  MCP_OBJECT: DurableObjectNamespace;

  // vars
  AUTH0_DOMAIN: string;
  AUTH0_CLIENT_ID: string;
  AUTH0_AUDIENCE: string;
  API_BASE_URL: string;
  MCP_SERVER_HOST: string;

  // secrets
  AUTH0_CLIENT_SECRET: string;
  COOKIE_ENCRYPTION_KEY: string;
}

/**
 * Per-grant context carried by the OAuth provider and exposed to the MCP agent
 * as `this.props`. The upstream Auth0 tokens live here, encrypted at rest by
 * the OAuth provider — MCP clients never see them.
 */
export interface Props {
  userId: string;
  email?: string;
  name?: string;
  /** Auth0 access token (JWT, aud=API_BASE_URL audience) forwarded to the API. */
  accessToken: string;
  /** Auth0 refresh token, if offline_access was granted. */
  refreshToken?: string;
  /** Epoch ms at which `accessToken` expires. */
  expiresAt: number;
  [key: string]: unknown;
}

/** Durable Object state for a single MCP session. */
export interface SessionState {
  /** Currently selected APImetrics project id (Apimetrics-Project-Id header). */
  projectId?: string;
  projectName?: string;
  /** Newest upstream tokens after a refresh, so a Durable Object restart keeps the session alive. */
  tokens?: { accessToken: string; refreshToken?: string; expiresAt: number };
}
