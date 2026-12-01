import { describe, expect, it } from "vitest";
import { GrantTokenRegistry } from "../src/mcp/session";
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
});
