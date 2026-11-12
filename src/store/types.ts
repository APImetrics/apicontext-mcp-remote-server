import type { OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js";
import type { GrantState } from "../types";

/**
 * Everything the server remembers, behind one interface so the same code runs
 * on Firestore (hosted) and in memory (tests, local development). Every record
 * carries `expiresAt` (epoch ms); Firestore deletes expired documents through
 * TTL policies, and both stores treat an expired record as absent on read.
 */
export interface Store {
  clients: ClientStore;
  pendingLogins: KeyedStore<PendingLogin>;
  authCodes: KeyedStore<AuthCodeRecord>;
  tokens: KeyedStore<TokenRecord>;
  grants: GrantStore;
}

export interface KeyedStore<T extends { expiresAt: number; usedAt?: number }> {
  get(id: string): Promise<T | undefined>;
  put(id: string, value: T): Promise<void>;
  delete(id: string): Promise<void>;
  /**
   * Read and delete as one indivisible step: of any number of concurrent
   * callers, exactly one receives the value. This is what makes a single-use
   * record (an authorization code) single-use.
   */
  consume(id: string): Promise<T | undefined>;
  /**
   * Mark a record used, keeping it: the caller that does so gets `first:
   * true`, anyone after (at once or later) gets `first: false` and can tell
   * a replay from a token that never existed. Absent or expired: undefined.
   */
  claim(id: string): Promise<{ value: T; first: boolean } | undefined>;
}

export interface ClientStore {
  get(clientId: string): Promise<OAuthClientInformationFull | undefined>;
  /** Write or rewrite a registration; `expiresAt` 0 means it does not expire. */
  put(client: OAuthClientInformationFull, expiresAt: number): Promise<void>;
}

export interface GrantStore extends KeyedStore<GrantRecord> {
  /** Merge a partial update into a grant (project selection, refreshed tokens). No-op if the grant is gone. */
  update(id: string, patch: Partial<Pick<GrantRecord, "encryptedProps" | "state" | "expiresAt">>): Promise<void>;
}

/**
 * Between /authorize and /callback: the MCP client's request, and our PKCE verifier for Auth0. Keyed by `state`.
 * `browserBinding` is the hash of the cookie /authorize set (src/auth/consent.ts): the consent decision and the
 * callback are only accepted from that browser. `consented` is set once the user agrees on the consent page; only
 * then is the login sent on to Auth0.
 */
export interface PendingLogin {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  scopes: string[];
  state?: string;
  resource?: string;
  codeVerifier: string;
  browserBinding: string;
  consented?: boolean;
  expiresAt: number;
}

/** An authorization code we issued, keyed by its hash. */
export interface AuthCodeRecord {
  clientId: string;
  grantId: string;
  codeChallenge: string;
  redirectUri: string;
  resource?: string;
  expiresAt: number;
}

/**
 * An access or refresh token we issued, keyed by its hash. A refresh token is
 * kept after use, marked with `usedAt`, until it would have expired: a second
 * use is then recognisable as a replay (exchangeRefreshToken).
 */
export interface TokenRecord {
  kind: "access" | "refresh";
  clientId: string;
  grantId: string;
  scopes: string[];
  resource?: string;
  expiresAt: number;
  usedAt?: number;
}

/** One user's authorization of one MCP client; outlives individual MCP sessions. */
export interface GrantRecord {
  clientId: string;
  userId: string;
  scopes: string[];
  /** Props (src/types.ts) encrypted with GRANT_ENCRYPTION_KEY. */
  encryptedProps: string;
  state: GrantState;
  createdAt: number;
  expiresAt: number;
}
