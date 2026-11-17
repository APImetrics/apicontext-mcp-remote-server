import type { OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js";
import type { ClientStore, GrantRecord, GrantStore, KeyedStore, Store } from "./types";

/** In-memory store for tests and local development. Forgets everything on restart. */
export function createMemoryStore(now: () => number = Date.now): Store {
  const clients = new Map<string, { client: OAuthClientInformationFull; expiresAt: number }>();
  const clientStore: ClientStore = {
    async get(id) {
      const c = clients.get(id);
      if (!c) return undefined;
      if (c.expiresAt && c.expiresAt <= now()) {
        clients.delete(id);
        return undefined;
      }
      return c.client;
    },
    async put(client, expiresAt) {
      clients.set(client.client_id, { client, expiresAt });
    },
  };

  const grantMap = new Map<string, GrantRecord>();
  const grantStore: GrantStore = {
    ...keyed<GrantRecord>(now, grantMap),
    async update(id, patch) {
      // Read and write with no await between them, so concurrent patches to one grant all land.
      const g = grantMap.get(id);
      if (g && g.expiresAt > now()) grantMap.set(id, { ...g, ...patch });
    },
  };

  return { clients: clientStore, pendingLogins: keyed(now), authCodes: keyed(now), tokens: keyed(now), grants: grantStore };
}

function keyed<T extends { expiresAt: number; usedAt?: number }>(now: () => number, m = new Map<string, T>()): KeyedStore<T> {
  return {
    async get(id) {
      const v = m.get(id);
      if (v && v.expiresAt <= now()) {
        m.delete(id);
        return undefined;
      }
      return v;
    },
    async put(id, value) {
      m.set(id, value);
    },
    async delete(id) {
      m.delete(id);
    },
    async consume(id) {
      // No await between the read and the delete, so nothing else can read in between.
      const v = m.get(id);
      m.delete(id);
      return v && v.expiresAt > now() ? v : undefined;
    },
    async move(fromId, toId, patch) {
      // No await between the read, the delete and the write, so nothing else can see one without the other.
      const v = m.get(fromId);
      m.delete(fromId);
      if (!v || v.expiresAt <= now()) return undefined;
      const moved = { ...v, ...patch };
      m.set(toId, moved);
      return moved;
    },
    async claim(id) {
      const v = m.get(id);
      if (!v || v.expiresAt <= now()) return undefined;
      const first = v.usedAt === undefined;
      if (first) m.set(id, { ...v, usedAt: now() });
      return { value: v, first };
    },
  };
}
