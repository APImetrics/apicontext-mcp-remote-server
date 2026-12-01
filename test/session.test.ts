import { describe, expect, it, vi } from "vitest";
import { GrantTokenRegistry, UNSAVED_HOLDER_GRACE_MS } from "../src/mcp/session";
import type { Props } from "../src/types";

const props = (refreshToken: string, expiresAt: number): Props => ({ userId: "u1", accessToken: `a-${refreshToken}`, refreshToken, expiresAt });

describe("GrantTokenRegistry", () => {
  it("forgets a grant's holder once its last session is gone", () => {
    const registry = new GrantTokenRegistry();
    const first = registry.acquire("g1", props("r1", 1000));
    registry.release("g1");
    expect(registry.acquire("g1", props("r1", 1000))).not.toBe(first);
  });

  it("keeps a holder whose refresh is running or unsaved, so a new session does not present the old refresh token", () => {
    const registry = new GrantTokenRegistry();
    for (const state of [{ refreshing: new Promise<void>(() => {}) }, { unsaved: true }]) {
      const holder = registry.acquire("g1", props("r1", 1000));
      // A refresh rotated the tokens in the holder; the store still has the old ones.
      Object.assign(holder, { refreshToken: "r2", expiresAt: 2000 }, state);
      registry.release("g1");
      const next = registry.acquire("g1", props("r1", 1000));
      expect(next).toBe(holder);
      expect(next.refreshToken).toBe("r2");
      // Done: the next release forgets it.
      Object.assign(holder, { refreshing: undefined, unsaved: false });
      registry.release("g1");
    }
  });

  it("forgets a released holder once its refresh has finished and been saved", async () => {
    const registry = new GrantTokenRegistry();
    const holder = registry.acquire("g1", props("r1", 1000));
    let finish!: () => void;
    holder.refreshing = new Promise<void>((r) => (finish = r));
    registry.release("g1");
    expect(registry.acquire("g1", props("r1", 1000))).toBe(holder); // still there mid-refresh: reacquired
    registry.release("g1");
    holder.refreshToken = "r2";
    holder.refreshing = undefined; // ApiClient clears it once the save is done
    finish();
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    expect(registry.acquire("g1", props("r2", 2000))).not.toBe(holder);
  });

  it("keeps a holder whose save failed for a grace period, then forgets it unless a session took it back", () => {
    vi.useFakeTimers();
    try {
      const registry = new GrantTokenRegistry();
      const kept = registry.acquire("g1", props("r1", 1000));
      kept.unsaved = true;
      registry.release("g1");
      vi.advanceTimersByTime(UNSAVED_HOLDER_GRACE_MS - 1);
      expect(registry.acquire("g1", props("r1", 1000))).toBe(kept); // taken back within the grace period
      vi.advanceTimersByTime(10);
      expect(registry.acquire("g1", props("r1", 1000))).toBe(kept); // and so not dropped when it ends

      const dropped = registry.acquire("g2", props("r1", 1000));
      dropped.unsaved = true;
      registry.release("g2");
      vi.advanceTimersByTime(UNSAVED_HOLDER_GRACE_MS + 1);
      expect(registry.acquire("g2", props("r1", 1000))).not.toBe(dropped);
    } finally {
      vi.useRealTimers();
    }
  });
});
