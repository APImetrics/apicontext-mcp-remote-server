import type { OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js";
import type { GrantState } from "../types";

/**
 * Everything the server remembers, behind one interface so the same code runs
 * on Firestore (hosted) and in memory (tests, local development). Every record
 * carries `expiresAt` (epoch ms); Firestore deletes expired documents through
 * TTL policies, and the memory store on read.
 */
export interface Store {
  clients: ClientStore;
  pendingLogins: KeyedStore<PendingLogin>;
  authCodes: KeyedStore<AuthCodeRecord>;
  tokens: KeyedStore<TokenRecord>;
  grants: GrantStore;
}

export interface KeyedStore<T extends { expiresAt: number }> {
  get(id: string): Promise<T | undefined>;
  put(id: string, value: T): Promise<void>;
  delete(id: string): Promise<void>;
}

export interface ClientStore {
  get(clientId: string): Promise<OAuthClientInformationFull | undefined>;
  put(client: OAuthClientInformationFull, expiresAt: number): Promise<void>;
}

export interface GrantStore extends KeyedStore<GrantRecord> {
  /** Merge a partial update into a grant (project selection, refreshed tokens). No-op if the grant is gone. */
  update(id: string, patch: Partial<Pick<GrantRecord, "encryptedProps" | "state" | "expiresAt">>): Promise<void>;
}

/** Between /authorize and /callback: the MCP client's request, and our PKCE verifier for Auth0. Keyed by `state`. */
export interface PendingLogin {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  scopes: string[];
  state?: string;
  resource?: string;
  codeVerifier: string;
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

/** An access or refresh token we issued, keyed by its hash. */
export interface TokenRecord {
  kind: "access" | "refresh";
  clientId: string;
  grantId: string;
  scopes: string[];
  resource?: string;
  expiresAt: number;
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
