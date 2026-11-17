import { createHash } from "node:crypto";
import { Firestore, Timestamp, type DocumentData } from "@google-cloud/firestore";
import type { OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js";
import type { ClientStore, GrantRecord, GrantStore, KeyedStore, Store } from "./types";

/**
 * Firestore (Native mode) store. One collection per record type; `expiresAt`
 * is written as a Timestamp field named `expireAt` so a Firestore TTL policy
 * on that field (terraform/main.tf) deletes expired documents. Reads still
 * check expiry themselves: TTL deletion runs within about a day, not at once.
 *
 * Only the parts of the Firestore client the store uses are typed here, so
 * tests can pass a stand-in.
 */
export interface FirestoreLike {
  collection(name: string): CollectionLike;
  runTransaction<T>(fn: (tx: TransactionLike) => Promise<T>): Promise<T>;
}
export interface CollectionLike {
  doc(id: string): DocLike;
}
export interface DocLike {
  get(): Promise<SnapshotLike>;
  set(data: DocumentData): Promise<unknown>;
  delete(): Promise<unknown>;
}
export interface SnapshotLike {
  exists: boolean;
  data(): DocumentData | undefined;
}
export interface TransactionLike {
  get(ref: DocLike): Promise<SnapshotLike>;
  update(ref: DocLike, data: DocumentData): unknown;
  set(ref: DocLike, data: DocumentData): unknown;
  delete(ref: DocLike): unknown;
}
export const COLLECTIONS = {
  clients: "oauth_clients",
  pendingLogins: "oauth_pending_logins",
  authCodes: "oauth_auth_codes",
  tokens: "oauth_tokens",
  grants: "oauth_grants",
} as const;

const TTL_FIELD = "expireAt";

export function createFirestoreStore(
  opts: { databaseId: string; projectId?: string },
  db: FirestoreLike = new Firestore({ databaseId: opts.databaseId, projectId: opts.projectId, ignoreUndefinedProperties: true }),
): Store {
  // A client_id may be a metadata document URL (slashes, any length), which cannot be a document id, so client
  // documents are keyed by a hash of the id and keep the id itself in the data.
  const clientsCol = db.collection(COLLECTIONS.clients);
  const clientDoc = (clientId: string) => clientsCol.doc(createHash("sha256").update(clientId).digest("hex"));
  const clients: ClientStore = {
    async get(id) {
      const snap = await clientDoc(id).get();
      const data = snap.data();
      if (!data || expired(data)) return undefined;
      const { [TTL_FIELD]: _ttl, ...client } = data;
      return client as OAuthClientInformationFull;
    },
    async put(client, expiresAt) {
      // Clients registered without expiry (client_secret_expires_at 0) get a far-future TTL rather than none.
      await clientDoc(client.client_id).set({ ...client, [TTL_FIELD]: ttl(expiresAt || Date.now() + TEN_YEARS_MS) });
    },
  };

  const grantsCol = db.collection(COLLECTIONS.grants);
  const grants: GrantStore = {
    ...keyed<GrantRecord>(db, COLLECTIONS.grants),
    async update(id, patch) {
      const ref = grantsCol.doc(id);
      await db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        // An expired grant is as good as gone even if the TTL sweep has not reached it: a patch must not revive it.
        if (!snap.exists || expired(snap.data()!)) return;
        const data: DocumentData = { ...patch };
        if (patch.expiresAt !== undefined) data[TTL_FIELD] = ttl(patch.expiresAt);
        // update(), not set() with merge: a patched field replaces the old value whole, so a new `state` map does
        // not keep keys of the previous one (merge would, and ignoreUndefinedProperties drops a cleared projectName).
        tx.update(ref, data);
      });
    },
  };

  return {
    clients,
    pendingLogins: keyed(db, COLLECTIONS.pendingLogins),
    authCodes: keyed(db, COLLECTIONS.authCodes),
    tokens: keyed(db, COLLECTIONS.tokens),
    grants,
  };
}

const TEN_YEARS_MS = 10 * 365 * 24 * 3600 * 1000;
const ttl = (epochMs: number) => Timestamp.fromMillis(epochMs);

/** Expired by the TTL timestamp every document carries, or by the numeric `expiresAt` most records also hold. */
function expired(data: DocumentData): boolean {
  const now = Date.now();
  const at = data[TTL_FIELD];
  if (at instanceof Timestamp && at.toMillis() <= now) return true;
  return typeof data.expiresAt === "number" && data.expiresAt <= now;
}

function strip<T>(data: DocumentData): T {
  const { [TTL_FIELD]: _ttl, ...value } = data;
  return value as T;
}

function keyed<T extends { expiresAt: number; usedAt?: number }>(db: FirestoreLike, name: string): KeyedStore<T> {
  const col = db.collection(name);
  return {
    async get(id) {
      const data = (await col.doc(id).get()).data();
      if (!data || expired(data)) return undefined;
      return strip<T>(data);
    },
    async put(id, value) {
      await col.doc(id).set({ ...value, [TTL_FIELD]: ttl(value.expiresAt) });
    },
    async delete(id) {
      await col.doc(id).delete();
    },
    async consume(id) {
      // A transaction: of concurrent consumers of one document, only the first commit sees it; the rest retry and find it gone.
      const ref = col.doc(id);
      return db.runTransaction(async (tx) => {
        const data = (await tx.get(ref)).data();
        if (!data) return undefined;
        tx.delete(ref);
        return expired(data) ? undefined : strip<T>(data);
      });
    },
    async move(fromId, toId, patch) {
      // One transaction: of concurrent movers and consumers of fromId, only the first commit sees it.
      const from = col.doc(fromId);
      const to = col.doc(toId);
      return db.runTransaction(async (tx) => {
        const data = (await tx.get(from)).data();
        if (!data) return undefined;
        tx.delete(from);
        if (expired(data)) return undefined;
        const moved = { ...strip<T>(data), ...patch };
        tx.set(to, { ...moved, [TTL_FIELD]: ttl(moved.expiresAt) });
        return moved;
      });
    },
    async claim(id) {
      const ref = col.doc(id);
      return db.runTransaction(async (tx) => {
        const data = (await tx.get(ref)).data();
        if (!data || expired(data)) return undefined;
        const first = data.usedAt === undefined;
        if (first) tx.update(ref, { usedAt: Date.now() });
        return { value: strip<T>(data), first };
      });
    },
  };
}
