import { describe, expect, it } from "vitest";
import { performanceQuality } from "../src/arazzo/transforms/performanceQuality";

const from = "2026-10-10T07:00:00Z", to = "2026-10-10T08:00:00Z";
describe("performance evidence quality", () => {
  it("flags the pilot's invalid window and conflicting count", () => {
    const actual = performanceQuality({ requestedFrom: from, requestedTo: to, window: { from: "a", to: "b" }, results: [{ sample_count: 90, metrics: { total: { sample_count: 96 } } }] });
    expect(actual.flags).toEqual(["UNVERIFIED_RETURNED_WINDOW", "METRIC_SAMPLE_CONFLICT:0:total"]);
  });
  it("permits matching instants and fewer measured metric samples", () => {
    const actual = performanceQuality({ requestedFrom: from, requestedTo: to, window: { from: "2026-10-10T07:00:00.000Z", to }, results: [{ sample_count: 90, metrics: { total: { sample_count: 80 } } }] });
    expect(actual.flags).toEqual([]);
  });
  it("flags a different or missing interval without treating it as health", () => {
    expect(performanceQuality({ requestedFrom: from, requestedTo: to, window: { from, to: "2026-10-10T09:00:00Z" }, results: [] }).flags).toEqual(["RETURNED_WINDOW_DIFFERS"]);
    expect(performanceQuality({ requestedFrom: from, requestedTo: to, results: [] }).flags).toEqual(["UNVERIFIED_RETURNED_WINDOW"]);
  });
});
