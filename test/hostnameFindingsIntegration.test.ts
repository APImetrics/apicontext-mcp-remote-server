import { describe, expect, it } from "vitest";
import { hostnameFindings } from "../src/arazzo/transforms/hostnameFindings";
import { TransformInputError } from "../src/arazzo/transforms/errors";

/**
 * Integration tests for the exact-host health investigation workflow.
 * These tests verify the transform works correctly in various scenarios
 * that might occur in production use.
 */

describe("hostname findings integration scenarios", () => {
  const window = { from: "2026-01-01T00:00:00Z", to: "2026-01-02T00:00:00Z" };

  it("handles a realistic mix of results with various edge cases", () => {
    const results = {
      failures: [
        {
          id: "f1",
          meta: {
            url: "https://api.shop.example/v1/checkout?api_key=secret123",
            call_id: "monitor-1",
            location_id: "us-east",
            start_time: "2026-01-01T10:00:00Z",
            result_category: "FAIL",
            http_code: 503,
            result: "Service unavailable",
          },
        },
        {
          id: "f2",
          meta: {
            url: "https://sub.shop.example/v1/api",
            start_time: "2026-01-01T11:00:00Z",
            result_category: "FAIL",
          },
        },
        {
          id: "f3",
          meta: {
            domain: "shop.example",
            start_time: "2026-01-01T12:00:00Z",
            result_category: "FAIL",
          },
        },
      ],
      warnings: [
        {
          id: "w1",
          meta: {
            url: "https://shop.example/v1/health",
            call_id: "monitor-2",
            location_id: "eu-west",
            start_time: "2026-01-01T09:00:00Z",
            result_category: "WARNING",
            http_code: 200,
          },
        },
      ],
      slow: [
        {
          id: "s1",
          meta: {
            url: "https://shop.example/v1/reports",
            call_id: "monitor-3",
            location_id: "us-west",
            start_time: "2026-01-01T14:00:00Z",
            result_category: "SLOW",
            http_code: 200,
          },
        },
      ],
    };

    const result = hostnameFindings({
      hostname: "shop.example",
      failures: results.failures,
      warnings: results.warnings,
      slow: results.slow,
      window,
    });

    // Should include f3 (domain match), w1, s1
    // Should exclude f1 (subdomain: api.shop.example) and f2 (subdomain: sub.shop.example)
    expect(result.findings).toHaveLength(3);
    expect(result.findings.map((f) => f.resultId).sort()).toEqual(["f3", "s1", "w1"]);
    // Excluded count is 0 because subdomains are filtered out before the excluded counter
    expect(result.excluded).toBe(0);
    expect(result.coverage).toBe("incomplete");

    // Verify sensitive data is not echoed
    const serialized = JSON.stringify(result);
    expect(serialized).not.toMatch(/secret123|api_key/);
  });

  it("handles timezone-aware timestamps correctly", () => {
    const results = {
      failures: [
        {
          id: "f1",
          meta: {
            url: "https://shop.example/",
            start_time: "2026-01-01T05:00:00-05:00", // 10:00 UTC
            result_category: "FAIL",
          },
        },
        {
          id: "f2",
          meta: {
            url: "https://shop.example/",
            start_time: "2026-01-01T15:00:00+05:00", // 10:00 UTC
            result_category: "FAIL",
          },
        },
      ],
    };

    const result = hostnameFindings({
      hostname: "shop.example",
      failures: results.failures,
      warnings: [],
      slow: [],
      window,
    });

    // Both should be included as they fall within the window
    expect(result.findings).toHaveLength(2);
  });

  it("handles missing optional fields gracefully", () => {
    const results = {
      failures: [
        {
          id: "minimal",
          meta: {
            domain: "shop.example",
            start_time: "2026-01-01T12:00:00Z",
            result_category: "FAIL",
            // Missing: url, call_id, location_id, http_code, result
          },
        },
      ],
    };

    const result = hostnameFindings({
      hostname: "shop.example",
      failures: results.failures,
      warnings: [],
      slow: [],
      window,
    });

    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toMatchObject({
      resultId: "minimal",
      monitorId: null,
      locationId: null,
      httpStatus: null,
    });
  });

  it("preserves result order within each category", () => {
    const results = {
      failures: [
        {
          id: "f1",
          meta: { url: "https://shop.example/", start_time: "2026-01-01T10:00:00Z", result_category: "FAIL" },
        },
        {
          id: "f2",
          meta: { url: "https://shop.example/", start_time: "2026-01-01T11:00:00Z", result_category: "FAIL" },
        },
        {
          id: "f3",
          meta: { url: "https://shop.example/", start_time: "2026-01-01T12:00:00Z", result_category: "FAIL" },
        },
      ],
    };

    const result = hostnameFindings({
      hostname: "shop.example",
      failures: results.failures,
      warnings: [],
      slow: [],
      window,
    });

    // Order should be preserved (by result ID grouping, not time)
    expect(result.findings).toHaveLength(3);
    expect(result.findings.map((f) => f.resultId)).toEqual(["f1", "f2", "f3"]);
  });

  it("handles very large result sets without performance issues", () => {
    // Generate 96 valid results (24 hours * 4 per hour = 96, all within the window)
    const largeResults = {
      failures: Array.from({ length: 96 }, (_, i) => ({
        id: `f${i}`,
        meta: {
          url: `https://shop.example/endpoint${i}`,
          start_time: `2026-01-01T${String(Math.floor(i / 4)).padStart(2, "0")}:${String((i % 4) * 15).padStart(2, "0")}:00Z`,
          result_category: "FAIL",
        },
      })),
    };

    const start = Date.now();
    const result = hostnameFindings({
      hostname: "shop.example",
      failures: largeResults.failures,
      warnings: [],
      slow: [],
      window,
    });
    const duration = Date.now() - start;

    expect(result.findings).toHaveLength(96);
    expect(duration).toBeLessThan(1000); // Should complete in under 1 second
  });

  it("rejects unicode hostnames", () => {
    // The hostname regex only allows ASCII alphanumeric characters, dots, and hyphens
    expect(() =>
      hostnameFindings({
        hostname: "café.example",
        failures: [],
        warnings: [],
        slow: [],
        window,
      }),
    ).toThrow(TransformInputError);
  });

  it("rejects hostnames with invalid characters", () => {
    const invalidHostnames = [
      "shop example", // space
      "shop\nexample", // newline
      "shop\texample", // tab
      "shop\x00example", // null byte
    ];

    for (const hostname of invalidHostnames) {
      expect(() =>
        hostnameFindings({
          hostname,
          failures: [],
          warnings: [],
          slow: [],
          window,
        }),
      ).toThrow(TransformInputError);
    }
  });

  it("handles edge case time windows", () => {
    // Very short window (1 second)
    const shortWindow = { from: "2026-01-01T00:00:00Z", to: "2026-01-01T00:00:01Z" };
    const result = hostnameFindings({
      hostname: "shop.example",
      failures: [
        {
          id: "f1",
          meta: { url: "https://shop.example/", start_time: "2026-01-01T00:00:00.500Z", result_category: "FAIL" },
        },
      ],
      warnings: [],
      slow: [],
      window: shortWindow,
    });

    expect(result.findings).toHaveLength(1);
  });

  it("handles results at exact window boundaries", () => {
    const result = hostnameFindings({
      hostname: "shop.example",
      failures: [
        {
          id: "boundary-start",
          meta: { url: "https://shop.example/", start_time: "2026-01-01T00:00:00Z", result_category: "FAIL" },
        },
        {
          id: "boundary-end",
          meta: { url: "https://shop.example/", start_time: "2026-01-02T00:00:00Z", result_category: "FAIL" },
        },
        {
          id: "just-before-end",
          meta: { url: "https://shop.example/", start_time: "2026-01-01T23:59:59Z", result_category: "FAIL" },
        },
      ],
      warnings: [],
      slow: [],
      window,
    });

    // Should include start and just-before-end, exclude end (exclusive)
    expect(result.findings).toHaveLength(2);
    expect(result.findings.map((f) => f.resultId).sort()).toEqual(["boundary-start", "just-before-end"]);
  });

  it("provides clear error messages for common mistakes", () => {
    // Missing window
    expect(() =>
      hostnameFindings({
        hostname: "shop.example",
        failures: [],
        warnings: [],
        slow: [],
      }),
    ).toThrow(/window/i);

    // Invalid hostname
    expect(() =>
      hostnameFindings({
        hostname: "",
        failures: [],
        warnings: [],
        slow: [],
        window,
      }),
    ).toThrow(/hostname/i);

    // Missing results arrays
    expect(() =>
      hostnameFindings({
        hostname: "shop.example",
        window,
      }),
    ).toThrow();
  });
});