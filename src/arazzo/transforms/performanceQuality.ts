/** Data-quality annotations only: they are not a health or root-cause assessment. */
export function performanceQuality({ results, window, requestedFrom, requestedTo }: Record<string, unknown>) {
  const flags: string[] = [];
  const instant = (value: unknown): number | null => {
    if (typeof value !== "string" || !/(?:Z|[+-]\d\d:\d\d)$/i.test(value)) return null;
    const n = Date.parse(value);
    return Number.isFinite(n) ? n : null;
  };
  const meta = window && typeof window === "object" ? window as Record<string, unknown> : {};
  const from = instant(meta.from), to = instant(meta.to);
  const expectedFrom = instant(requestedFrom), expectedTo = instant(requestedTo);
  if (from === null || to === null || from >= to) flags.push("UNVERIFIED_RETURNED_WINDOW");
  else if (expectedFrom === null || expectedTo === null || expectedFrom >= expectedTo || from !== expectedFrom || to !== expectedTo) flags.push("RETURNED_WINDOW_DIFFERS");
  if (!Array.isArray(results)) flags.push("MISSING_PERFORMANCE_GROUPS");
  else results.forEach((row: any, i: number) => {
    const n = row?.sample_count;
    if (!Number.isInteger(n) || n < 0 || !row?.metrics || typeof row.metrics !== "object" || Array.isArray(row.metrics)) {
      flags.push(`INVALID_GROUP:${i}`); return;
    }
    for (const [metric, value] of Object.entries(row.metrics) as [string, any][]) {
      const count = value?.sample_count;
      if (!Number.isInteger(count) || count < 0 || count > n) flags.push(`METRIC_SAMPLE_CONFLICT:${i}:${metric}`);
    }
  });
  return { flags, note: flags.length
    ? "Evidence is incomplete or inconsistent. Do not assert health, availability, or latency for the requested window from these results; inspect the returned coverage and reconcile conflicts first."
    : "Data-quality checks passed. The observations do not establish the health of unobserved locations or identify a cause." };
}
