import { describe, expect, it } from "vitest";
import { publicMonitorIdentity, publicMonitorInventory } from "../src/arazzo/transforms/inventoryExposure";

describe("monitor inventory exposure", () => {
  it("omits request headers, bodies, custom credentials and URL secrets", () => {
    const result = publicMonitorInventory({ monitors: [{ id: "m1", meta: { name: "Demo", monitor_type: "api", secret: "private" },
      request: { url: "https://user:pass@example.com/path?token=secret#fragment", method: "GET", headers: [{ key: "Authorization", value: "Bearer secret" }], body: "secret" } }] });
    expect(result).toEqual([{ id: "m1", meta: { name: "Demo", monitor_type: "api" }, request: { url: "https://example.com/path", method: "GET" } }]);
    expect(JSON.stringify(result)).not.toMatch(/secret|Bearer|pass|fragment/);
  });
  it("drops invalid URLs and rejects malformed monitor lists", () => {
    expect(publicMonitorInventory({ monitors: [{ id: "m2", request: { url: "not a url" } }] })).toEqual([{ id: "m2", meta: {} }]);
    expect(() => publicMonitorInventory({ monitors: null })).toThrow();
  });
  it("returns only identity for a monitor containing request credentials", () => {
    const result = publicMonitorIdentity({ monitor: { id: "m1", name: "Demo", request: { headers: [{ value: "Bearer SECRET" }], body: "PRIVATE" } } });
    expect(result).toEqual({ id: "m1", name: "Demo" });
    expect(JSON.stringify(result)).not.toMatch(/SECRET|PRIVATE/);
  });
});
