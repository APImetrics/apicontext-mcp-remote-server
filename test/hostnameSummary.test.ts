import { describe, expect, it } from "vitest";
import { hostnameSummary } from "../src/arazzo/transforms/hostnameSummary";
import { TransformInputError } from "../src/arazzo/transforms/errors";

/**
 * Tests for the comprehensive hostname summary transform.
 * 
 * These tests verify that the transform correctly:
 * - Combines performance data and findings
 * - Reports coverage gaps explicitly
 * - Distinguishes between different types of gaps
 * - Provides actionable next steps
 * - Never establishes overall health or diagnoses cause
 */

describe("hostnameSummary transform", () => {
  const window = { from: "2026-01-01T00:00:00Z", to: "2026-01-02T00:00:00Z" };
  const emptyQuality = { flags: [], note: "No issues" };

  it("rejects invalid hostnames", () => {
    const baseArgs = {
      window,
      apiResults: [],
      browserResults: [],
      apiWindow: window,
      browserWindow: window,
      apiQuality: emptyQuality,
      browserQuality: emptyQuality,
      findings: { findings: [], excluded: 0 },
    };

    expect(() => hostnameSummary({ ...baseArgs, hostname: "" })).toThrow(TransformInputError);
    expect(() => hostnameSummary({ ...baseArgs, hostname: "shop.example/path" })).toThrow(TransformInputError);
    expect(() => hostnameSummary({ ...baseArgs, hostname: "*.example" })).toThrow(TransformInputError);
    expect(() => hostnameSummary({ ...baseArgs, hostname: "shop..example" })).toThrow(TransformInputError);
  });

  it("rejects invalid windows", () => {
    expect(() =>
      hostnameSummary({
        hostname: "shop.example",
        window: { from: "2026-01-02T00:00:00Z", to: "2026-01-01T00:00:00Z" },
        apiResults: [],
        browserResults: [],
        apiWindow: window,
        browserWindow: window,
        apiQuality: emptyQuality,
        browserQuality: emptyQuality,
        findings: { findings: [], excluded: 0 },
      }),
    ).toThrow(/window/i);

    expect(() =>
      hostnameSummary({
        hostname: "shop.example",
        window: null,
        apiResults: [],
        browserResults: [],
        apiWindow: window,
        browserWindow: window,
        apiQuality: emptyQuality,
        browserQuality: emptyQuality,
        findings: { findings: [], excluded: 0 },
      }),
    ).toThrow(/window/i);
  });

  it("returns insufficient_evidence when no data is available", () => {
    const result = hostnameSummary({
      hostname: "shop.example",
      window,
      apiResults: [],
      browserResults: [],
      apiWindow: window,
      browserWindow: window,
      apiQuality: emptyQuality,
      browserQuality: emptyQuality,
      findings: { findings: [], excluded: 0 },
    });

    expect(result.status).toBe("insufficient_evidence");
    expect(result.coverage).toBe("incomplete");
    expect(result.observations).toHaveLength(0);
    expect(result.findings).toHaveLength(0);
    expect(result.gaps).toContain("NO_API_PERFORMANCE_DATA");
    expect(result.gaps).toContain("NO_BROWSER_PERFORMANCE_DATA");
    expect(result.gaps).toContain("NO_FINDINGS_IN_WINDOW");
    expect(result.nextSteps.length).toBeGreaterThan(0);
  });

  it("includes API observations with sample counts", () => {
    const apiResults = [
      {
        monitor_id: "m1",
        location_id: "us-east",
        sample_count: 100,
        metrics: {
          total: { sample_count: 100 },
          dns: { sample_count: 100 },
          response: { sample_count: 100 },
        },
      },
    ];

    const result = hostnameSummary({
      hostname: "shop.example",
      window,
      apiResults,
      browserResults: [],
      apiWindow: window,
      browserWindow: window,
      apiQuality: emptyQuality,
      browserQuality: emptyQuality,
      findings: {
        findings: [
          {
            resultId: "r1",
            category: "PASS",
            monitorId: "m1",
            locationId: "us-east",
            observedAt: "2026-01-01T12:00:00Z",
            httpStatus: 200,
          },
        ],
        excluded: 0,
      },
    });

    expect(result.observations).toHaveLength(1);
    expect(result.observations[0]).toMatchObject({
      monitorId: "m1",
      locationId: "us-east",
      type: "api",
      sampled: 100,
    });
    expect(result.gaps).toContain("NO_BROWSER_PERFORMANCE_DATA");
  });

  it("includes browser observations with sample counts", () => {
    const browserResults = [
      {
        monitor_id: "m2",
        location_id: "eu-west",
        sample_count: 50,
        metrics: {
          lcp: { sample_count: 50 },
          fcp: { sample_count: 50 },
        },
      },
    ];

    const result = hostnameSummary({
      hostname: "shop.example",
      window,
      apiResults: [],
      browserResults,
      apiWindow: window,
      browserWindow: window,
      apiQuality: emptyQuality,
      browserQuality: emptyQuality,
      findings: {
        findings: [
          {
            resultId: "r1",
            category: "PASS",
            monitorId: "m2",
            locationId: "eu-west",
            observedAt: "2026-01-01T12:00:00Z",
            httpStatus: 200,
          },
        ],
        excluded: 0,
      },
    });

    expect(result.observations).toHaveLength(1);
    expect(result.observations[0]).toMatchObject({
      monitorId: "m2",
      locationId: "eu-west",
      type: "browser",
      sampled: 50,
    });
    expect(result.gaps).toContain("NO_API_PERFORMANCE_DATA");
  });

  it("includes findings from hostname findings transform", () => {
    const findings = {
      findings: [
        {
          resultId: "r1",
          category: "FAIL",
          monitorId: "m1",
          locationId: "us-east",
          observedAt: "2026-01-01T12:00:00Z",
          httpStatus: 503,
        },
      ],
      excluded: 2,
    };

    const result = hostnameSummary({
      hostname: "shop.example",
      window,
      apiResults: [],
      browserResults: [],
      apiWindow: window,
      browserWindow: window,
      apiQuality: emptyQuality,
      browserQuality: emptyQuality,
      findings,
    });

    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toMatchObject({
      resultId: "r1",
      category: "FAIL",
      httpStatus: 503,
    });
    expect(result.excluded).toBe(2);
  });

  it("reports quality flags as gaps", () => {
    const apiQuality = {
      flags: ["RETURNED_WINDOW_DIFFERS", "METRIC_SAMPLE_CONFLICT:0:total"],
      note: "Evidence is incomplete",
    };

    const result = hostnameSummary({
      hostname: "shop.example",
      window,
      apiResults: [{ monitor_id: "m1", location_id: "us-east", sample_count: 10, metrics: {} }],
      browserResults: [],
      apiWindow: window,
      browserWindow: window,
      apiQuality,
      browserQuality: emptyQuality,
      findings: {
        findings: [
          {
            resultId: "r1",
            category: "PASS",
            monitorId: "m1",
            locationId: "us-east",
            observedAt: "2026-01-01T12:00:00Z",
            httpStatus: 200,
          },
        ],
        excluded: 0,
      },
    });

    expect(result.gaps).toContain("RETURNED_WINDOW_DIFFERS");
    expect(result.gaps).toContain("METRIC_SAMPLE_CONFLICT:0:total");
    expect(result.nextSteps.some(s => s.includes("Reconcile"))).toBe(true);
  });

  it("distinguishes between unavailable and no data", () => {
    const result1 = hostnameSummary({
      hostname: "shop.example",
      window,
      apiResults: null, // Unavailable
      browserResults: [], // Available but empty
      apiWindow: window,
      browserWindow: window,
      apiQuality: emptyQuality,
      browserQuality: emptyQuality,
      findings: { findings: [], excluded: 0 },
    });

    expect(result1.gaps).toContain("API_PERFORMANCE_UNAVAILABLE");
    expect(result1.gaps).toContain("NO_BROWSER_PERFORMANCE_DATA");

    const result2 = hostnameSummary({
      hostname: "shop.example",
      window,
      apiResults: [], // Available but empty
      browserResults: undefined, // Unavailable
      apiWindow: window,
      browserWindow: window,
      apiQuality: emptyQuality,
      browserQuality: emptyQuality,
      findings: { findings: [], excluded: 0 },
    });

    expect(result2.gaps).toContain("NO_API_PERFORMANCE_DATA");
    expect(result2.gaps).toContain("BROWSER_PERFORMANCE_UNAVAILABLE");
  });

  it("provides appropriate next steps based on gaps", () => {
    const result = hostnameSummary({
      hostname: "shop.example",
      window,
      apiResults: [],
      browserResults: [],
      apiWindow: window,
      browserWindow: window,
      apiQuality: emptyQuality,
      browserQuality: emptyQuality,
      findings: { findings: [], excluded: 0 },
    });

    expect(result.nextSteps).toContain("Check API monitor schedules and last execution times");
    expect(result.nextSteps).toContain("Check browser monitor schedules and last execution times");
    expect(result.nextSteps).toContain("Verify monitoring coverage is complete for this hostname");
  });

  it("suggests peer comparison when data is complete", () => {
    const result = hostnameSummary({
      hostname: "shop.example",
      window,
      apiResults: [{ monitor_id: "m1", location_id: "us-east", sample_count: 100, metrics: {} }],
      browserResults: [{ monitor_id: "m1", location_id: "eu-west", sample_count: 50, metrics: {} }],
      apiWindow: window,
      browserWindow: window,
      apiQuality: emptyQuality,
      browserQuality: emptyQuality,
      findings: {
        findings: [
          {
            resultId: "r1",
            category: "PASS",
            monitorId: "m1",
            locationId: "us-east",
            observedAt: "2026-01-01T12:00:00Z",
            httpStatus: 200,
          },
        ],
        excluded: 0,
      },
    });

    expect(result.nextSteps).toContain("Compare regional performance against peers to establish baseline");
  });

  it("reports partial_evidence status when data exists but gaps remain", () => {
    const result = hostnameSummary({
      hostname: "shop.example",
      window,
      apiResults: [{ monitor_id: "m1", location_id: "us-east", sample_count: 100, metrics: {} }],
      browserResults: [],
      apiWindow: window,
      browserWindow: window,
      apiQuality: emptyQuality,
      browserQuality: emptyQuality,
      findings: {
        findings: [
          {
            resultId: "r1",
            category: "PASS",
            monitorId: "m1",
            locationId: "us-east",
            observedAt: "2026-01-01T12:00:00Z",
            httpStatus: 200,
          },
        ],
        excluded: 0,
      },
    });

    expect(result.status).toBe("partial_evidence");
    expect(result.observations.length).toBeGreaterThan(0);
  });

  it("reports observations_available when data exists with no gaps", () => {
    const result = hostnameSummary({
      hostname: "shop.example",
      window,
      apiResults: [{ monitor_id: "m1", location_id: "us-east", sample_count: 100, metrics: {} }],
      browserResults: [{ monitor_id: "m1", location_id: "eu-west", sample_count: 50, metrics: {} }],
      apiWindow: window,
      browserWindow: window,
      apiQuality: emptyQuality,
      browserQuality: emptyQuality,
      findings: {
        findings: [
          {
            resultId: "r1",
            category: "PASS",
            monitorId: "m1",
            locationId: "us-east",
            observedAt: "2026-01-01T12:00:00Z",
            httpStatus: 200,
          },
        ],
        excluded: 0,
      },
    });

    expect(result.status).toBe("observations_available");
    expect(result.gaps).toHaveLength(0);
  });

  it("always returns incomplete coverage", () => {
    const result = hostnameSummary({
      hostname: "shop.example",
      window,
      apiResults: [{ monitor_id: "m1", location_id: "us-east", sample_count: 100, metrics: {} }],
      browserResults: [{ monitor_id: "m2", location_id: "eu-west", sample_count: 50, metrics: {} }],
      apiWindow: window,
      browserWindow: window,
      apiQuality: emptyQuality,
      browserQuality: emptyQuality,
      findings: {
        findings: [],
        excluded: 0,
      },
    });

    expect(result.coverage).toBe("incomplete");
    expect(result.note).toContain("does not establish overall health");
  });

  it("preserves hostname in lowercase", () => {
    const result = hostnameSummary({
      hostname: "Shop.Example",
      window,
      apiResults: [],
      browserResults: [],
      apiWindow: window,
      browserWindow: window,
      apiQuality: emptyQuality,
      browserQuality: emptyQuality,
      findings: { findings: [], excluded: 0 },
    });

    expect(result.hostname).toBe("shop.example");
  });

  it("includes window in response", () => {
    const result = hostnameSummary({
      hostname: "shop.example",
      window,
      apiResults: [],
      browserResults: [],
      apiWindow: window,
      browserWindow: window,
      apiQuality: emptyQuality,
      browserQuality: emptyQuality,
      findings: { findings: [], excluded: 0 },
    });

    expect(result.window).toEqual(window);
  });
});
