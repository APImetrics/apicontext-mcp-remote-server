import { describe, expect, it } from "vitest";
import { hostnameSummary } from "../src/arazzo/transforms/hostnameSummary";
import { TransformInputError } from "../src/arazzo/transforms/errors";

describe("hostnameSummary transform", () => {
  const window = { from: "2026-01-01T00:00:00Z", to: "2026-01-02T00:00:00Z" };

  it("rejects invalid hostnames", () => {
    const baseArgs = {
      window,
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
        findings: { findings: [], excluded: 0 },
      }),
    ).toThrow(/window/i);

    expect(() =>
      hostnameSummary({
        hostname: "shop.example",
        window: null,
        findings: { findings: [], excluded: 0 },
      }),
    ).toThrow(/window/i);
  });

  const finding = { resultId: "r1", category: "FAIL", monitorId: "m1", locationId: "us-east", observedAt: "2026-01-01T12:00:00Z", httpStatus: 503 };
  const summarize = (findings: unknown[] = [], excluded = 0, hostname = "shop.example") =>
    hostnameSummary({ hostname, window, findings: { findings, excluded } });

  it("returns insufficient_evidence when there are no records", () => {
    const result = summarize();
    expect(result.status).toBe("insufficient_evidence");
    expect(result.gaps).toEqual(["PERFORMANCE_NOT_QUERIED", "NO_FINDINGS_IN_WINDOW"]);
    expect(result.nextSteps).toEqual(["Verify monitoring coverage is complete for this hostname"]);
  });

  it("says performance was not queried, without claiming data is missing or advising on schedules", () => {
    const result = summarize([finding], 2);
    expect(result.gaps).toEqual(["PERFORMANCE_NOT_QUERIED"]);
    expect(result.status).toBe("partial_evidence");
    expect(result.findings).toEqual([finding]);
    expect(result.excluded).toBe(2);
    expect(JSON.stringify(result)).not.toMatch(/schedule|NO_(API|BROWSER)/i);
  });

  it("puts findings after coverage, gaps and note so truncated text keeps them", () => {
    const keys = Object.keys(summarize([finding]));
    expect(keys.at(-1)).toBe("findings");
    expect(keys.indexOf("note")).toBeLessThan(keys.indexOf("findings"));
  });

  it("always returns incomplete coverage", () => {
    const result = summarize();
    expect(result.coverage).toBe("incomplete");
    expect(result.note).toContain("does not establish overall health");
  });

  it("returns the hostname in lowercase with the window", () => {
    const result = summarize([], 0, "Shop.Example");
    expect(result.hostname).toBe("shop.example");
    expect(result.window).toEqual(window);
  });
});
