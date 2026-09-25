import { describe, expect, it } from "vitest";
import { buildRegionalEvidence, normalizePerformanceGroups } from "../src/arazzo/transforms/performance";
import { inventorySummary } from "../src/arazzo/transforms/inventorySummary";
import { toZod } from "../src/mcp/schema";
import { findResources } from "../src/arazzo/transforms/findResources";
import { summarizeRunOutcome } from "../src/arazzo/transforms/runOutcome";
import { z } from "zod";

const group = (locationId: string | null, sample_count: number, pass_count: number, metrics: Record<string, any>) => ({
  key: locationId ? { location_id: locationId } : {},
  sample_count,
  pass_count,
  top_location_id: locationId,
  metrics,
});

describe("normalizePerformanceGroups", () => {
  it("normalizes rows, drops unknown metrics and guards zero samples", () => {
    const rows = normalizePerformanceGroups({
      kind: "api",
      results: [
        group("b", 0, 0, { total: { sample_count: 0, mean: null } }),
        group("a", 100, 97, { total: { sample_count: 100, mean: 250, p50: 200, p90: 400 }, lcp: { mean: 1 } }),
      ],
    });
    expect(rows.map((r) => r.groupKey.locationId)).toEqual(["a", "b"]);
    expect(rows[0]).toEqual({
      groupKey: { locationId: "a" },
      sampleCount: 100,
      passCount: 97,
      availability: 0.97,
      metrics: { total: { sampleCount: 100, mean: 250, p50: 200, p90: 400, p95: null, p99: null } },
    });
    expect(rows[1].availability).toBeNull();
    expect(rows[1].metrics.total.mean).toBeNull();
  });

  it("rejects malformed input", () => {
    expect(() => normalizePerformanceGroups({ kind: "api", results: {} })).toThrow(/must be an array/);
    expect(() => normalizePerformanceGroups({ kind: "mcp", results: [] })).toThrow(/kind/);
  });
});

describe("buildRegionalEvidence", () => {
  const api = [
    group("base", 120, 120, { total: { sample_count: 120, p50: 200 }, dns: { sample_count: 120, p50: 0 } }),
    group("tokyo", 10, 9, { total: { sample_count: 10, p50: 300 }, dns: { sample_count: 10, p50: 5 } }),
  ];

  it("computes baseline-relative deltas with quality flags", () => {
    const ev = buildRegionalEvidence({ apiResults: api, browserResults: [], baselineLocationId: "base", locationIds: ["base", "tokyo", "sydney"] });
    const [base, tokyo, sydney] = ev.api.locations;
    expect(base).toMatchObject({ isBaseline: true, metrics: { total: { value: 200, baseline: 200, delta: 0, deltaPct: 0 } } });
    expect(tokyo.metrics.total).toEqual({ value: 300, baseline: 200, delta: 100, deltaPct: 50 });
    expect(tokyo.availabilityDelta).toBe(-0.1);
    expect(tokyo.quality).toContain("LOW_SAMPLE");
    // Division by a zero baseline yields no percentage, and is flagged.
    expect(tokyo.metrics.dns).toEqual({ value: 5, baseline: 0, delta: 5, deltaPct: null });
    expect(tokyo.quality).toContain("ZERO_BASELINE:dns");
    expect(sydney).toMatchObject({ sampleCount: 0, quality: ["NO_DATA"], metrics: { total: { value: null, delta: null } } });
    expect(ev.note).toMatch(/No statistical significance/);
  });

  it("handles an absent baseline and a baseline outside the set", () => {
    const ev = buildRegionalEvidence({ apiResults: api, browserResults: [], baselineLocationId: "paris", locationIds: ["base", "tokyo"] });
    expect(ev.quality).toContain("BASELINE_NOT_IN_LOCATIONS");
    expect(ev.api.quality).toEqual(["NO_BASELINE_DATA"]);
    expect(ev.api.locations.every((l) => Object.values(l.metrics).every((m) => m.delta === null))).toBe(true);
    expect(ev.browser.locations.every((l) => l.quality.includes("NO_DATA"))).toBe(true);
  });
});

describe("inventorySummary", () => {
  it("counts resources, monitor types and agents; tolerates empties", () => {
    const s = inventorySummary({
      monitors: [{ meta: { monitor_type: "api" } }, { meta: { monitor_type: "www" } }, { meta: {} }],
      workflows: [{}],
      schedules: [],
      agents: { agents: { a: { agent: { country: "fr" }, agent_type: "www" }, b: { agent: {} } } },
    });
    expect(s).toEqual({
      monitors: { total: 3, byType: { api: 2, www: 1 } },
      workflows: { total: 1 },
      schedules: { total: 0 },
      agents: { total: 2, byType: { api: 1, www: 1 }, byCountry: { FR: 1, unknown: 1 } },
    });
  });
});

describe("toZod (recursive MCP schemas)", () => {
  const schema = {
    type: "object" as const,
    additionalProperties: false,
    required: ["markets"],
    properties: {
      markets: {
        type: "array" as const,
        minItems: 1,
        items: {
          type: "object" as const,
          additionalProperties: false,
          required: ["key", "channels"],
          properties: {
            key: { type: "string" as const, pattern: "^[a-z_]+$" },
            channels: { type: "array" as const, uniqueItems: true, maxItems: 2, items: { type: "string" as const, enum: ["http", "browser"] } },
            weight: { type: "integer" as const, minimum: 1, maximum: 10, default: 5 },
          },
        },
      },
    },
  };

  it("retains nested constraints, array enums and defaults in the published JSON Schema", () => {
    const json = z.toJSONSchema(toZod(schema), { io: "input" }) as any;
    const item = json.properties.markets.items;
    expect(json.additionalProperties).toBe(false);
    expect(json.properties.markets.minItems).toBe(1);
    expect(item.additionalProperties).toBe(false);
    expect(item.properties.key.pattern).toBe("^[a-z_]+$");
    expect(item.properties.channels).toMatchObject({ uniqueItems: true, maxItems: 2, items: { enum: ["http", "browser"] } });
    expect(item.properties.weight).toMatchObject({ minimum: 1, maximum: 10, default: 5 });
  });

  it("enforces them at parse time", () => {
    const t = toZod(schema);
    expect(t.safeParse({ markets: [{ key: "fr", channels: ["http"] }] }).success).toBe(true);
    expect(t.safeParse({ markets: [{ key: "FR", channels: ["http"] }] }).success).toBe(false);
    expect(t.safeParse({ markets: [{ key: "fr", channels: ["http", "http"] }] }).success).toBe(false);
    expect(t.safeParse({ markets: [{ key: "fr", channels: ["ftp"] }] }).success).toBe(false);
    expect(t.safeParse({ markets: [{ key: "fr", channels: [], secret: "x" }] }).success).toBe(false);
    expect(t.safeParse({ markets: [] }).success).toBe(false);
  });
});

describe("findResources", () => {
  const monitors = [
    { id: "m1", meta: { monitor_type: "api", name: "Checkout API", tags: ["prod"] }, request: { url: "https://EX.com/api/", method: "GET" } },
    { id: "m2", meta: { monitor_type: "www", name: "Home page", tags: [] }, setup: { url: "https://ex.com" } },
  ];
  const workflows = [{ id: "w1", meta: { name: "Journey" }, workflow: { call_ids: ["m1"] } }];
  const schedules = [{ meta: { id: "s1", name: "Every 5" }, schedule: { frequency: 300, target_ids: ["m1", "w1"], regions: ["all"], locations: [] } }];

  it("matches by url (normalized) and reports membership", () => {
    const r = findResources({ monitors, workflows, schedules, filters: { url: "https://ex.com/api" } });
    expect(r.total).toBe(1);
    expect(r.matches[0]).toMatchObject({ id: "m1", schedules: [{ id: "s1", frequency: 300 }], workflows: [{ id: "w1" }] });
  });

  it("filters by type/tag/ids and truncates to limit", () => {
    expect(findResources({ monitors, workflows, schedules, filters: { type: "schedule" } }).matches[0]).toMatchObject({ id: "s1", targetIds: ["m1", "w1"] });
    expect(findResources({ monitors, workflows, schedules, filters: { tag: "prod" } }).matches.map((m) => m.id)).toEqual(["m1"]);
    expect(findResources({ monitors, workflows, schedules, filters: { ids: ["w1", "m2"] } }).matches.map((m) => m.id)).toEqual(["w1", "m2"]); // sorted by kind
    const r = findResources({ monitors, workflows, schedules, filters: { query: "e", limit: 1 } });
    expect(r).toMatchObject({ truncated: true, total: 4 });
    expect(r.matches).toHaveLength(1);
  });

  it("refuses an empty filter", () => {
    expect(() => findResources({ monitors, workflows, schedules, filters: {} })).toThrow(/at least one/);
  });
});

describe("summarizeRunOutcome", () => {
  it("treats PASS and SLOW as passed and tolerates missing fields", () => {
    expect(summarizeRunOutcome({ resultId: "r", meta: { result_category: "slow", result: "OK" } })).toMatchObject({ passed: true, category: "SLOW" });
    expect(summarizeRunOutcome({ resultId: "r", meta: { result_category: "FAIL" } })).toMatchObject({ passed: false, result: null, locationId: null });
    expect(summarizeRunOutcome({ resultId: "r", meta: {} }).passed).toBeNull();
  });
});
