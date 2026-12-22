import { hostnameFindings } from "./hostnameFindings";
import { TransformInputError } from "./errors";

/**
 * Hostname health summary from execution records, with explicit coverage and gaps.
 * Performance data is not queried. Never establishes overall health or diagnoses cause;
 * coverage is always incomplete.
 *
 * `findings` comes last so a truncated text rendering keeps the coverage, gaps and note.
 */
export function hostnameSummary(args: Record<string, unknown>) {
  const { hostname, window, findings } = args;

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

  const findingList = Array.isArray((findings as any)?.findings) ? (findings as any).findings : [];
  const excludedCount = typeof (findings as any)?.excluded === "number" ? (findings as any).excluded : 0;

  const gaps = ["PERFORMANCE_NOT_QUERIED"];
  const nextSteps: string[] = [];
  if (findingList.length === 0 && excludedCount === 0) {
    gaps.push("NO_FINDINGS_IN_WINDOW");
    nextSteps.push("Verify monitoring coverage is complete for this hostname");
  }

  const executionEvidence = args.passes === undefined ? undefined : hostnameFindings(args, true);
  const observedPasses = executionEvidence?.findings.filter((result) => result.category === "PASS") ?? [];
  if (observedPasses.length > 0) {
    nextSteps.unshift("Use monitor_health for an observed API monitor ID to verify counts and sampling coverage for this window");
  }

  return {
    hostname: hostname.toLowerCase(),
    window: { from: w.from, to: w.to },
    coverage: "incomplete",
    gaps,
    note: "This summary shows observed evidence and coverage gaps only. It does not establish overall health, diagnose cause, or predict future behavior. No observations does not mean the host is healthy. Inspect gaps and suggested next steps before drawing conclusions.",
    status: findingList.length > 0 || observedPasses.length > 0 ? "partial_evidence" : "insufficient_evidence",
    nextSteps,
    ...(executionEvidence && {
      observedExecutions: {
        count: executionEvidence.findings.length,
        passCount: observedPasses.length,
        latestPass: observedPasses.reduce<(typeof observedPasses)[number] | null>((latest, result) =>
          !latest || Date.parse(result.observedAt as string) > Date.parse(latest.observedAt as string) ? result : latest, null),
        scope: "Lower-bound counts from exact-host records in returned pages. Missing records leave execution and coverage unknown, and latestPass may not be the most recent pass.",
      },
    }),
    excluded: excludedCount,
    findings: findingList,
  };
}
