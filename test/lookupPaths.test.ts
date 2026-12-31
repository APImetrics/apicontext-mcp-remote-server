import { describe, expect, it } from "vitest";
import { findResources } from "../src/arazzo/transforms/findResources";

const monitors = [{ id: "m", meta: { name: "Checkout", monitor_type: "api", tags: ["Live"] } }];
const workflows = ["a", "b", "other"].map(id => ({
  id, meta: { name: id }, workflow: { call_ids: id === "other" ? ["unrelated"] : ["m"] },
}));
const run = (targets: string[], filters: object = { ids: ["m"] }) => findResources({
  monitors, workflows, filters,
  schedules: [{ meta: { id: "s", name: "Nightly" }, schedule: { target_ids: targets } }],
});

describe("resource lookup paths", () => {
  for (let mask = 0; mask < 16; mask++) {
    const targets = ["m", "a", "b", "other"].filter((_, i) => mask & (1 << i));
    it("reports direct schedules and containing workflows for " + JSON.stringify(targets), () => {
      const match = run(targets).matches[0];
      // A schedule reached through a workflow, if listed, is marked with that workflow.
      const direct = match.schedules.filter(s => !("viaWorkflowId" in s));
      expect(direct.map(s => s.id)).toEqual(mask & 1 ? ["s"] : []);
      expect(match.workflows!.map(w => w.id)).toEqual(["a", "b"]);
    });
  }
  it("explains exact tag case and offers one relaxation without echoing raw filter values", () => {
    const result = run([], { query: "check", tag: "live" });
    expect(result.total).toBe(0);
    expect(result).toMatchObject({ appliedFilters: ["query", "tag"], nextStep: expect.stringMatching(/tag.*case/i) });
    expect(JSON.stringify(result)).not.toContain('"live"');
  });
  it("suggests only a change that actually produces results", () => {
    const r = run([], { query: "wrong", tag: "Live" });
    expect(r).toMatchObject({ nextStep: expect.stringMatching(/query/) });
    expect(run([], { query: "wrong", tag: "missing" })).not.toHaveProperty("nextStep");
  });
});
