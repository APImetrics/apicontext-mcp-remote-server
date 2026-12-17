import { hostnameFindings } from "./hostnameFindings";
import { TransformInputError } from "./errors";

/**
 * Extract the last observed timestamp for a monitor from findings data.
 * Returns the most recent observedAt timestamp or null if not available.
 */
function extractLastObserved(findings: any[], monitorId: string | null): string | null {
  if (!monitorId || !Array.isArray(findings) || findings.length === 0) {
    return null;
  }

  let latest: string | null = null;
  for (const finding of findings) {
    if (
      finding &&
      typeof finding === "object" &&
      "monitorId" in finding &&
      "observedAt" in finding &&
      finding.monitorId === monitorId
    ) {
      const observedAt = (finding as any).observedAt;
      if (typeof observedAt === "string") {
        const timestamp = Date.parse(observedAt);
        if (Number.isFinite(timestamp)) {
          if (latest === null || timestamp > Date.parse(latest)) {
            latest = observedAt;
          }
        }
      }
    }
  }

  return latest;
}

type PerformanceRow = { 
  monitor_id?: string;
  location_id?: string;
  sample_count?: number;
  metrics?: Record<string, unknown>;
};

type Finding = {
  resultId: string;
  category: string;
  monitorId: string | null;
  locationId: string | null;
  observedAt: string;
  httpStatus: number | null;
};

/**
 * Comprehensive hostname health summary with explicit coverage and gap analysis.
 * 
 * This transform combines performance data and findings to provide:
 * - Matched checks with sampled/pass counts
 * - Last execution time or unknown
 * - Explicit coverage gaps
 * - Distinction between zero observations, no match, unavailable data, and stale evidence
 * - Suggested next verification steps
 * 
 * Never establishes overall health or diagnoses cause. Always returns incomplete coverage.
 */
export function hostnameSummary(args: Record<string, unknown>) {
  const { 
    hostname, 
    window, 
    apiResults, 
    browserResults, 
    apiWindow, 
    browserWindow,
    apiQuality,
    browserQuality,
    findings 
  } = args;

  if (typeof hostname !== "string" || !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(hostname) || hostname.includes("..")) {
    throw new TransformInputError("hostnameSummary: expected a valid hostname");
  }
  
  if (!window || typeof window !== "object") {
    throw new TransformInputError("hostnameSummary: missing window");
  }

  const w = window as { from?: string; to?: string };
  const from = Date.parse(w.from ?? ""), to = Date.parse(w.to ?? "");
  if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to) {
    throw new TransformInputError("hostnameSummary: invalid window");
  }

  const target = hostname.toLowerCase();
  const gaps: string[] = [];
  const observations: Array<{
    monitorId: string | null;
    locationId: string | null;
    type: "api" | "browser";
    sampled: number;
    passed: number;
    lastObserved: string | null;
    quality: string[];
  }> = [];

  // Process findings
  const findingList = Array.isArray((findings as any)?.findings) ? (findings as any).findings : [];
  const excludedCount = typeof (findings as any)?.excluded === "number" ? (findings as any).excluded : 0;

  // Extract monitor IDs from findings to filter performance data
  const matchedHostnames = new Set<string>();
  for (const finding of findingList) {
    if (finding && typeof finding === "object" && "monitorId" in finding) {
      const monitorId = (finding as any).monitorId;
      if (typeof monitorId === "string") {
        matchedHostnames.add(monitorId);
      }
    }
  }

  // Process API performance results
  if (Array.isArray(apiResults)) {
    // Filter performance rows by hostname using matched monitors from findings
    // This enforces hostname isolation: only include monitors that appear in findings
    // When no findings exist, include no performance data (prevents data leakage)
    const matched = apiResults.filter((row: PerformanceRow) => {
      const monitorId = typeof row.monitor_id === "string" ? row.monitor_id : null;
      if (!monitorId) return false;
      
      // Only include monitors that have findings for this hostname
      // This prevents absent-host queries from leaking unrelated monitor data
      return matchedHostnames.has(monitorId);
    });

    for (const row of matched) {
      const sampleCount = typeof row.sample_count === "number" ? row.sample_count : 0;
      const metrics = row.metrics || {};
      
      // Calculate passed count (sum of metrics with valid sample counts)
      let passed = 0;
      for (const value of Object.values(metrics)) {
        if (value && typeof value === "object" && "sample_count" in value) {
          const sampleCount = (value as { sample_count?: unknown }).sample_count;
          if (typeof sampleCount === "number" && sampleCount > 0) {
            passed += sampleCount;
          }
        }
      }

      observations.push({
        monitorId: typeof row.monitor_id === "string" ? row.monitor_id : null,
        locationId: typeof row.location_id === "string" ? row.location_id : null,
        type: "api",
        sampled: sampleCount,
        passed,
        lastObserved: extractLastObserved(findingList, typeof row.monitor_id === "string" ? row.monitor_id : null),
        quality: (apiQuality as any)?.flags || [],
      });
    }

    if (matched.length === 0) {
      gaps.push("NO_API_PERFORMANCE_DATA");
    }
  } else {
    gaps.push("API_PERFORMANCE_UNAVAILABLE");
  }

  // Check API quality flags
  if (apiQuality && typeof apiQuality === "object" && Array.isArray((apiQuality as any).flags)) {
    const flags = (apiQuality as any).flags;
    if (flags.length > 0) {
      gaps.push(...flags);
    }
  }

  // Process browser performance results
  if (Array.isArray(browserResults)) {
    // Filter browser performance rows by hostname using the same matched monitors from findings
    // This enforces hostname isolation: only include monitors that appear in findings
    const matched = browserResults.filter((row: PerformanceRow) => {
      const monitorId = typeof row.monitor_id === "string" ? row.monitor_id : null;
      if (!monitorId) return false;
      
      // Only include monitors that have findings for this hostname
      return matchedHostnames.has(monitorId);
    });

    for (const row of matched) {
      const sampleCount = typeof row.sample_count === "number" ? row.sample_count : 0;
      const metrics = row.metrics || {};
      
      let passed = 0;
      for (const value of Object.values(metrics)) {
        if (value && typeof value === "object" && "sample_count" in value) {
          const sampleCount = (value as { sample_count?: unknown }).sample_count;
          if (typeof sampleCount === "number" && sampleCount > 0) {
            passed += sampleCount;
          }
        }
      }

      observations.push({
        monitorId: typeof row.monitor_id === "string" ? row.monitor_id : null,
        locationId: typeof row.location_id === "string" ? row.location_id : null,
        type: "browser",
        sampled: sampleCount,
        passed,
        lastObserved: extractLastObserved(findingList, typeof row.monitor_id === "string" ? row.monitor_id : null),
        quality: (browserQuality as any)?.flags || [],
      });
    }

    if (matched.length === 0) {
      gaps.push("NO_BROWSER_PERFORMANCE_DATA");
    }
  } else {
    gaps.push("BROWSER_PERFORMANCE_UNAVAILABLE");
  }

  // Check browser quality flags
  if (browserQuality && typeof browserQuality === "object" && Array.isArray((browserQuality as any).flags)) {
    const flags = (browserQuality as any).flags;
    if (flags.length > 0) {
      gaps.push(...flags);
    }
  }

  if (findingList.length === 0 && excludedCount === 0) {
    gaps.push("NO_FINDINGS_IN_WINDOW");
  }

  // Determine coverage status
  const hasObservations = observations.length > 0;
  const hasFindings = findingList.length > 0;
  const hasGaps = gaps.length > 0;

  // Generate next steps based on gaps
  const nextSteps: string[] = [];
  if (gaps.includes("NO_API_PERFORMANCE_DATA") || gaps.includes("API_PERFORMANCE_UNAVAILABLE")) {
    nextSteps.push("Check API monitor schedules and last execution times");
  }
  if (gaps.includes("NO_BROWSER_PERFORMANCE_DATA") || gaps.includes("BROWSER_PERFORMANCE_UNAVAILABLE")) {
    nextSteps.push("Check browser monitor schedules and last execution times");
  }
  if (gaps.includes("NO_FINDINGS_IN_WINDOW")) {
    nextSteps.push("Verify monitoring coverage is complete for this hostname");
  }
  if (gaps.some(g => g.includes("WINDOW_DIFFERS") || g.includes("UNVERIFIED"))) {
    nextSteps.push("Reconcile returned data windows with requested windows");
  }
  if (nextSteps.length === 0 && hasObservations && hasFindings) {
    nextSteps.push("Compare regional performance against peers to establish baseline");
  }

  const executionEvidence = args.passes === undefined ? undefined : hostnameFindings(args, true);
  const observedPasses = executionEvidence?.findings.filter((result) => result.category === "PASS") ?? [];
  if (observedPasses.length > 0) {
    nextSteps.unshift("Use monitor_health for an observed API monitor ID to verify counts and sampling coverage for this window");
  }

  return {
    hostname: target,
    window: { from: w.from, to: w.to },
    observations,
    ...(executionEvidence && {
      observedExecutions: {
        count: executionEvidence.findings.length,
        passCount: observedPasses.length,
        latestPass: observedPasses.reduce<(typeof observedPasses)[number] | null>((latest, result) =>
          !latest || Date.parse(result.observedAt as string) > Date.parse(latest.observedAt as string) ? result : latest, null),
        scope: "Lower-bound counts from exact-host records in returned pages. Missing records leave execution and coverage unknown.",
      },
    }),
    findings: findingList,
    excluded: excludedCount,
    gaps,
    coverage: "incomplete",
    note: "This summary shows observed evidence and coverage gaps only. It does not establish overall health, diagnose cause, or predict future behavior. No observations does not mean the host is healthy. Inspect gaps and suggested next steps before drawing conclusions.",
    nextSteps,
    status: hasObservations || hasFindings || observedPasses.length > 0
      ? (hasGaps ? "partial_evidence" : "observations_available")
      : "insufficient_evidence",
  };
}
