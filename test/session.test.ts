import { describe, expect, it, vi } from "vitest";
import { GrantTokenRegistry, UNSAVED_HOLDER_GRACE_MS } from "../src/mcp/session";
import type { Props } from "../src/types";

const props = (refreshToken: string, expiresAt: number): Props => ({ userId: "u1", accessToken: `a-${refreshToken}`, refreshToken, expiresAt });

describe("GrantTokenRegistry", () => {
  it("forgets a grant's holder once every acquire has been released", () => {
    const registry = new GrantTokenRegistry();
    const first = registry.acquire("g1", props("r1", 1000)); // a live session
    registry.acquire("g1", props("r1", 1000)); // an initialize still being answered
    registry.release("g1");
    expect(registry.holds("g1")).toBe(true); // one reference left
    registry.release("g1");
    expect(registry.holds("g1")).toBe(false);
    expect(registry.acquire("g1", props("r1", 1000))).not.toBe(first);
  });

  it("ignores a release with nothing acquired", () => {
    const registry = new GrantTokenRegistry();
    registry.release("g1");
    registry.acquire("g1", props("r1", 1000));
    registry.release("g1");
    registry.release("g1"); // one too many: no effect
    expect(registry.holds("g1")).toBe(false);
  });

  it("keeps a released holder until its refresh has finished and been saved, so the old refresh token is never reused", async () => {
    const registry = new GrantTokenRegistry();
    const holder = registry.acquire("g1", props("r1", 1000));
    let finish!: () => void;
    holder.refreshing = new Promise<void>((r) => (finish = r));
    registry.release("g1");
    // A rotated token, not yet saved: a new session gets this holder, not one built from the stored "r1".
    holder.refreshToken = "r2";
    const again = registry.acquire("g1", props("r1", 1000));
    expect(again).toBe(holder);
    expect(again.refreshToken).toBe("r2");
    registry.release("g1");
    holder.refreshing = undefined; // ApiClient clears it once the save is done
    finish();
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    expect(registry.holds("g1")).toBe(false);
  });

  it("keeps a holder whose save failed for a grace period, then forgets it", () => {
    vi.useFakeTimers();
    try {
      const registry = new GrantTokenRegistry();
      const holder = registry.acquire("g1", props("r1", 1000));
      holder.unsaved = true;
      registry.release("g1");
      vi.advanceTimersByTime(UNSAVED_HOLDER_GRACE_MS - 1);
      expect(registry.holds("g1")).toBe(true);
      vi.advanceTimersByTime(2);
      expect(registry.holds("g1")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives each release its own grace period: a timer from an earlier one does nothing", () => {
    vi.useFakeTimers();
    try {
      const registry = new GrantTokenRegistry();
      const holder = registry.acquire("g1", props("r1", 1000));
      holder.unsaved = true;
      registry.release("g1"); // first grace period starts
      vi.advanceTimersByTime(UNSAVED_HOLDER_GRACE_MS / 2);
      expect(registry.acquire("g1", props("r1", 1000))).toBe(holder); // a session takes it back
      registry.release("g1"); // and lets it go again: a second, full grace period
      vi.advanceTimersByTime(UNSAVED_HOLDER_GRACE_MS / 2 + 1); // the first timer fires
      expect(registry.holds("g1")).toBe(true);
      vi.advanceTimersByTime(UNSAVED_HOLDER_GRACE_MS / 2);
      expect(registry.holds("g1")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
