import { describe, expect, it } from "vitest";
import { hostnameFindings } from "../src/arazzo/transforms/hostnameFindings";

const window = { from: "2026-01-01T00:00:00Z", to: "2026-01-02T00:00:00Z" };

const makeResult = (id: string, host: string, time: string = "2026-01-01T12:00:00Z", category: string = "FAIL") => ({
  id,
  meta: {
    url: `https://${host}/api/endpoint`,
    call_id: "monitor-1",
    location_id: "us-west",
    start_time: time,
    result_category: category,
    http_code: category === "FAIL" ? 503 : 200,
    result: "some status text",
  },
});

describe("hostname findings transform", () => {
  describe("exact hostname boundaries", () => {
    it("matches exact hostname case-insensitively", () => {
      const x = hostnameFindings({
        hostname: "shop.example",
        failures: [makeResult("a", "shop.example")],
        warnings: [],
        slow: [],
        window,
      });
      expect(x.findings).toHaveLength(1);
      expect(x.hostname).toBe("shop.example");
    });

    it("excludes subdomain matches", () => {
      const x = hostnameFindings({
        hostname: "shop.example",
        failures: [
          makeResult("a", "shop.example"),
          makeResult("b", "sub.shop.example"),
          makeResult("c", "api.shop.example"),
        ],
        warnings: [],
        slow: [],
        window,
      });
      expect(x.findings).toHaveLength(1);
      expect(x.findings[0].resultId).toBe("a");
    });

    it("excludes parent domain matches", () => {
      const x = hostnameFindings({
        hostname: "sub.shop.example",
        failures: [
          makeResult("a", "example"),
          makeResult("b", "shop.example"),
          makeResult("c", "sub.shop.example"),
        ],
        warnings: [],
        slow: [],
        window,
      });
      expect(x.findings).toHaveLength(1);
      expect(x.findings[0].resultId).toBe("c");
    });

    it("excludes similar-looking hostnames", () => {
      const x = hostnameFindings({
        hostname: "shop.example",
        failures: [
          makeResult("a", "shop.example"),
          makeResult("b", "shopexample.com"),
          makeResult("c", "shop.example.org"),
          makeResult("d", "shop.example.evil"),
        ],
        warnings: [],
        slow: [],
        window,
      });
      expect(x.findings).toHaveLength(1);
      expect(x.findings[0].resultId).toBe("a");
    });

    it("rejects wildcard hostnames", () => {
      expect(() =>
        hostnameFindings({
          hostname: "*.example",
          failures: [],
          warnings: [],
          slow: [],
          window,
        }),
      ).toThrow();
    });

    it("rejects hostnames with paths", () => {
      expect(() =>
        hostnameFindings({
          hostname: "shop.example/api",
          failures: [],
          warnings: [],
          slow: [],
          window,
        }),
      ).toThrow();
    });
  });

  describe("empty and partial observations", () => {
    it("returns empty findings with incomplete coverage when no results match", () => {
      const x = hostnameFindings({
        hostname: "shop.example",
        failures: [],
        warnings: [],
        slow: [],
        window,
      });
      expect(x.findings).toEqual([]);
      expect(x.excluded).toBe(0);
      expect(x.coverage).toBe("incomplete");
      expect(x.note).toMatch(/does not mean/);
    });

    it("returns partial results when only some categories match", () => {
      const x = hostnameFindings({
        hostname: "shop.example",
        failures: [makeResult("a", "shop.example")],
        warnings: [],
        slow: [makeResult("b", "shop.example", "2026-01-01T13:00:00Z", "SLOW")],
        window,
      });
      expect(x.findings).toHaveLength(2);
      expect(x.findings.map((f) => f.category).sort()).toEqual(["FAIL", "SLOW"]);
    });

    it("excludes malformed records without ids", () => {
      const x = hostnameFindings({
        hostname: "shop.example",
        failures: [
          { meta: { url: "https://shop.example/", start_time: "2026-01-01T12:00:00Z", result_category: "FAIL" } },
          makeResult("valid", "shop.example"),
        ],
        warnings: [],
        slow: [],
        window,
      });
      expect(x.findings).toHaveLength(1);
      expect(x.excluded).toBe(1);
    });

    it("excludes records with invalid timestamps", () => {
      const x = hostnameFindings({
        hostname: "shop.example",
        failures: [
          makeResult("old", "shop.example", "2025-12-31T23:59:59Z"),
          makeResult("boundary", "shop.example", "2026-01-01T00:00:00Z"),
          makeResult("invalid", "shop.example", "not-a-date"),
          makeResult("future", "shop.example", "2026-01-02T00:00:00Z"),
        ],
        warnings: [],
        slow: [],
        window,
      });
      expect(x.findings).toHaveLength(1);
      expect(x.findings[0].resultId).toBe("boundary");
      expect(x.excluded).toBe(3);
    });
  });

  describe("slow passing results", () => {
    it("includes slow results in findings", () => {
      const x = hostnameFindings({
        hostname: "shop.example",
        failures: [],
        warnings: [],
        slow: [makeResult("slow1", "shop.example", "2026-01-01T12:00:00Z", "SLOW")],
        window,
      });
      expect(x.findings).toHaveLength(1);
      expect(x.findings[0].category).toBe("SLOW");
    });

    it("combines failures, warnings, and slow results", () => {
      const x = hostnameFindings({
        hostname: "shop.example",
        failures: [makeResult("f1", "shop.example")],
        warnings: [makeResult("w1", "shop.example", "2026-01-01T13:00:00Z", "WARNING")],
        slow: [makeResult("s1", "shop.example", "2026-01-01T14:00:00Z", "SLOW")],
        window,
      });
      expect(x.findings).toHaveLength(3);
      expect(x.findings.map((f) => f.category).sort()).toEqual(["FAIL", "SLOW", "WARNING"]);
    });

    it("excludes passing results", () => {
      const x = hostnameFindings({
        hostname: "shop.example",
        failures: [makeResult("fail", "shop.example")],
        warnings: [makeResult("pass", "shop.example", "2026-01-01T13:00:00Z", "PASS")],
        slow: [],
        window,
      });
      expect(x.findings).toHaveLength(1);
      expect(x.excluded).toBe(1);
    });
  });

  describe("stale and inconsistent data", () => {
    it("excludes results outside the time window", () => {
      const x = hostnameFindings({
        hostname: "shop.example",
        failures: [
          makeResult("before", "shop.example", "2025-12-31T23:00:00Z"),
          makeResult("in-window", "shop.example", "2026-01-01T12:00:00Z"),
          makeResult("after", "shop.example", "2026-01-02T01:00:00Z"),
        ],
        warnings: [],
        slow: [],
        window,
      });
      expect(x.findings).toHaveLength(1);
      expect(x.findings[0].resultId).toBe("in-window");
      expect(x.excluded).toBe(2);
    });

    it("excludes records with mismatched categories", () => {
      const x = hostnameFindings({
        hostname: "shop.example",
        failures: [
          {
            id: "mismatch",
            meta: {
              url: "https://shop.example/",
              start_time: "2026-01-01T12:00:00Z",
              result_category: "WARNING", // Listed in failures but category is WARNING
            },
          },
        ],
        warnings: [],
        slow: [],
        window,
      });
      expect(x.findings).toEqual([]);
      expect(x.excluded).toBe(1);
    });

    it("excludes records with conflicting domain and URL", () => {
      const x = hostnameFindings({
        hostname: "shop.example",
        failures: [
          {
            id: "conflict",
            meta: {
              domain: "shop.example",
              url: "https://other.example/",
              start_time: "2026-01-01T12:00:00Z",
              result_category: "FAIL",
            },
          },
        ],
        warnings: [],
        slow: [],
        window,
      });
      expect(x.findings).toEqual([]);
      expect(x.excluded).toBe(1);
    });

    it("excludes records with invalid URLs", () => {
      const x = hostnameFindings({
        hostname: "shop.example",
        failures: [
          {
            id: "invalid-url",
            meta: {
              url: "not-a-valid-url",
              start_time: "2026-01-01T12:00:00Z",
              result_category: "FAIL",
            },
          },
          makeResult("valid", "shop.example"),
        ],
        warnings: [],
        slow: [],
        window,
      });
      expect(x.findings).toHaveLength(1);
      expect(x.excluded).toBe(1);
    });

    it("excludes duplicate result ids", () => {
      const x = hostnameFindings({
        hostname: "shop.example",
        failures: [
          makeResult("dup", "shop.example", "2026-01-01T12:00:00Z"),
          makeResult("dup", "shop.example", "2026-01-01T13:00:00Z"),
        ],
        warnings: [],
        slow: [],
        window,
      });
      expect(x.findings).toEqual([]);
      expect(x.excluded).toBe(2);
    });
  });

  describe("project isolation and data redaction", () => {
    it("does not echo sensitive query parameters", () => {
      const x = hostnameFindings({
        hostname: "shop.example",
        failures: [
          {
            id: "secret",
            meta: {
              url: "https://shop.example/checkout?api_key=secret123&token=abc",
              start_time: "2026-01-01T12:00:00Z",
              result_category: "FAIL",
              result: "sensitive error message",
            },
          },
        ],
        warnings: [],
        slow: [],
        window,
      });
      const serialized = JSON.stringify(x);
      expect(serialized).not.toMatch(/secret123|api_key|token=abc|sensitive/);
      expect(x.findings).toHaveLength(1);
    });

    it("preserves monitor and location ids for follow-up", () => {
      const x = hostnameFindings({
        hostname: "shop.example",
        failures: [
          {
            id: "r1",
            meta: {
              url: "https://shop.example/",
              call_id: "monitor-xyz",
              location_id: "eu-central",
              start_time: "2026-01-01T12:00:00Z",
              result_category: "FAIL",
            },
          },
        ],
        warnings: [],
        slow: [],
        window,
      });
      expect(x.findings[0]).toMatchObject({
        resultId: "r1",
        monitorId: "monitor-xyz",
        locationId: "eu-central",
      });
    });

    it("handles missing optional fields gracefully", () => {
      const x = hostnameFindings({
        hostname: "shop.example",
        failures: [
          {
            id: "minimal",
            meta: {
              domain: "shop.example",
              start_time: "2026-01-01T12:00:00Z",
              result_category: "FAIL",
            },
          },
        ],
        warnings: [],
        slow: [],
        window,
      });
      expect(x.findings).toHaveLength(1);
      expect(x.findings[0].monitorId).toBeNull();
      expect(x.findings[0].locationId).toBeNull();
    });
  });

  describe("invalid window handling", () => {
    it("rejects invalid window objects", () => {
      expect(() =>
        hostnameFindings({
          hostname: "shop.example",
          failures: [],
          warnings: [],
          slow: [],
          window: {},
        }),
      ).toThrow();
    });

    it("rejects windows where from >= to", () => {
      expect(() =>
        hostnameFindings({
          hostname: "shop.example",
          failures: [],
          warnings: [],
          slow: [],
          window: { from: "2026-01-02T00:00:00Z", to: "2026-01-01T00:00:00Z" },
        }),
      ).toThrow();
    });

    it("rejects windows with invalid timestamps", () => {
      expect(() =>
        hostnameFindings({
          hostname: "shop.example",
          failures: [],
          warnings: [],
          slow: [],
          window: { from: "invalid", to: "2026-01-02T00:00:00Z" },
        }),
      ).toThrow();
    });
  });

  describe("coverage and verification notes", () => {
    it("always returns incomplete coverage to avoid false confidence", () => {
      const x = hostnameFindings({
        hostname: "shop.example",
        failures: [makeResult("a", "shop.example")],
        warnings: [],
        slow: [],
        window,
      });
      expect(x.coverage).toBe("incomplete");
      expect(x.note).toMatch(/Existing failures/);
      expect(x.note).toMatch(/does not mean/);
    });

    it("includes the time window in the response", () => {
      const x = hostnameFindings({
        hostname: "shop.example",
        failures: [],
        warnings: [],
        slow: [],
        window,
      });
      expect(x.window).toEqual(window);
    });
  });
});