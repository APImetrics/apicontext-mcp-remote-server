/** Settings the server reads from the environment (see src/config.ts). */
export interface Env {
  AUTH0_DOMAIN: string;
  AUTH0_CLIENT_ID: string;
  AUTH0_AUDIENCE: string;
  API_BASE_URL: string;
  /** Origin of the web app that Result links open. loadConfig defaults it to API_BASE_URL's origin. */
  WEB_APP_URL?: string;
  /**
   * Canonical public origin of this server, e.g. https://mcp-qc.apimetrics.io. Records stored before the server
   * answered on more than one host carry no origin and belong to this one (src/auth/provider.ts).
   */
  MCP_SERVER_HOST: string;

  // secrets
  AUTH0_CLIENT_SECRET: string;
  /** 32 random bytes as hex; encrypts the upstream Auth0 tokens stored with each grant. */
  GRANT_ENCRYPTION_KEY: string;
}

/**
 * Per-grant context: the signed-in user and the upstream Auth0 tokens. Stored
 * encrypted at rest (src/auth/crypto.ts) and never shown to MCP clients, which
 * only ever hold this server's own tokens.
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

/**
 * What a grant remembers between MCP sessions: the selected project, and the
 * newest upstream tokens after a refresh (so a rotated refresh token is never
 * reused by a later session on the same grant).
 */
export interface GrantState {
  /** Currently selected APImetrics project id (Apimetrics-Project-Id header). */
  projectId?: string;
  projectName?: string;
}
