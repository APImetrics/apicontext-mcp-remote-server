import { rowLimitProblem } from "../buckets";
import { TransformInputError } from "./errors";

export const API_METRICS = ["total", "dns", "connect", "tls", "ttfb", "response"] as const;
export const BROWSER_METRICS = [
  "lcp", "fcp", "cls", "fid", "ttfb", "total", "dns", "tcp", "tls", "request", "response",
  "dom_processing", "dom_content_loaded", "load_event_end", "resources_count", "page_weight",
] as const;
const MEASURES = ["mean", "p50", "p90", "p95", "p99"] as const;
type Measure = (typeof MEASURES)[number];

export interface MetricValues {
  sampleCount: number;
  mean: number | null;
  p50: number | null;
  p90: number | null;
  p95: number | null;
  p99: number | null;
}

export interface PerformanceRow {
  groupKey: { monitorId?: string; locationId?: string; intervalStart?: string };
  sampleCount: number;
  passCount: number;
  /** passCount / sampleCount; null when there are no samples. */
  availability: number | null;
  metrics: Record<string, MetricValues>;
}

/**
 * Normalize `query-api-performance` / `query-browser-performance` results into
 * consistent rows. Unknown metrics are dropped, missing values become null,
 * and availability is never computed from zero samples. With an `interval`,
 * more rows than one response can show are refused, never cut.
 */
export function normalizePerformanceGroups(args: Record<string, unknown>): PerformanceRow[] {
  const { results, kind } = args;
  if (!Array.isArray(results)) throw new TransformInputError("normalizePerformanceGroups: `results` must be an array");
  if (kind !== "api" && kind !== "browser") {
    throw new TransformInputError('normalizePerformanceGroups: `kind` must be "api" or "browser"');
  }
  const allowed = new Set<string>(kind === "api" ? API_METRICS : BROWSER_METRICS);

  const rows = results.map((r: Record<string, any>): PerformanceRow => {
    const sampleCount = num(r?.sample_count) ?? 0;
    const passCount = num(r?.pass_count) ?? 0;
    const metrics: Record<string, MetricValues> = {};
    for (const [name, m] of Object.entries<Record<string, unknown>>(r?.metrics ?? {})) {
      if (!allowed.has(name)) continue;
      metrics[name] = {
        sampleCount: num(m?.sample_count) ?? 0,
        mean: num(m?.mean),
        p50: num(m?.p50),
        p90: num(m?.p90),
        p95: num(m?.p95),
        p99: num(m?.p99),
      };
    }
    const key = r?.key ?? {};
    return {
      groupKey: {
        ...(key.monitor_id ? { monitorId: String(key.monitor_id) } : {}),
        ...(key.location_id ? { locationId: String(key.location_id) } : {}),
        ...(key.interval_start ? { intervalStart: String(key.interval_start) } : {}),
      },
      sampleCount,
      passCount,
      availability: sampleCount > 0 ? round(passCount / sampleCount, 4) : null,
      metrics,
    };
  });

  if (args.interval !== undefined) {
    const groups = new Set(rows.map((r) => `${r.groupKey.monitorId ?? ""}|${r.groupKey.locationId ?? ""}`)).size;
    const problem = rowLimitProblem(rows.length, groups, args.window as { from: string; to: string });
    if (problem) throw new TransformInputError(problem);
  }

  return rows.sort((a, b) => sortKey(a).localeCompare(sortKey(b)));
}

export interface LocationEvidence {
  locationId: string;
  isBaseline: boolean;
  sampleCount: number;
  availability: number | null;
  availabilityDelta: number | null;
  metrics: Record<string, { value: number | null; baseline: number | null; delta: number | null; deltaPct: number | null }>;
  quality: string[];
}

/**
 * Baseline-relative regional comparison for API and browser results grouped
 * by location. Descriptive only — deltas, sample counts and quality flags, no
 * significance claims. All divisions are guarded.
 */
export function buildRegionalEvidence(args: Record<string, unknown>) {
  const { apiResults, browserResults, baselineLocationId, locationIds } = args;
  const measure = (args.measure ?? "p50") as Measure;
  const minSamples = (args.minSamples ?? 30) as number;
  if (!Array.isArray(locationIds) || locationIds.some((l) => typeof l !== "string")) {
    throw new TransformInputError("buildRegionalEvidence: `locationIds` must be an array of strings");
  }
  if (typeof baselineLocationId !== "string") {
    throw new TransformInputError("buildRegionalEvidence: `baselineLocationId` must be a string");
  }
  if (!MEASURES.includes(measure)) throw new TransformInputError(`buildRegionalEvidence: unknown measure "${measure}"`);
  if (typeof minSamples !== "number" || minSamples < 0) {
    throw new TransformInputError("buildRegionalEvidence: `minSamples` must be a non-negative number");
  }

  const quality: string[] = [];
  if (new Set(locationIds).size < 2) quality.push("FEWER_THAN_TWO_LOCATIONS");
  if (!locationIds.includes(baselineLocationId)) quality.push("BASELINE_NOT_IN_LOCATIONS");

  const compare = (kind: "api" | "browser", results: unknown) => {
    const rows = normalizePerformanceGroups({ results, kind });
    const byLocation = new Map(rows.filter((r) => r.groupKey.locationId).map((r) => [r.groupKey.locationId!, r]));
    const base = byLocation.get(baselineLocationId);
    const kindQuality: string[] = base ? [] : ["NO_BASELINE_DATA"];
    const metricNames = [...new Set(rows.flatMap((r) => Object.keys(r.metrics)))].sort();

    const locations: LocationEvidence[] = (locationIds as string[]).map((id) => {
      const row = byLocation.get(id);
      const flags: string[] = [];
      if (!row) flags.push("NO_DATA");
      else if (row.sampleCount < minSamples) flags.push("LOW_SAMPLE");
      const metrics: LocationEvidence["metrics"] = {};
      for (const m of metricNames) {
        const value = row?.metrics[m]?.[measure] ?? null;
        const baseline = base?.metrics[m]?.[measure] ?? null;
        if (row && value === null) flags.push(`MISSING_METRIC:${m}`);
        const delta = value !== null && baseline !== null ? round(value - baseline, 4) : null;
        const deltaPct = delta !== null && baseline !== null && baseline !== 0 ? round((delta / baseline) * 100, 2) : null;
        if (delta !== null && baseline === 0) flags.push(`ZERO_BASELINE:${m}`);
        metrics[m] = { value, baseline, delta, deltaPct };
      }
      const availability = row?.availability ?? null;
      const baseAvailability = base?.availability ?? null;
      return {
        locationId: id,
        isBaseline: id === baselineLocationId,
        sampleCount: row?.sampleCount ?? 0,
        availability,
        availabilityDelta: availability !== null && baseAvailability !== null ? round(availability - baseAvailability, 4) : null,
        metrics,
        quality: flags,
      };
    });
    return { quality: kindQuality, locations };
  };

  return {
    baselineLocationId,
    measure,
    minSamples,
    quality,
    api: compare("api", apiResults),
    browser: compare("browser", browserResults),
    note: "Descriptive comparison against the baseline location. No statistical significance is claimed.",
  };
}

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function round(n: number, places: number): number {
  const f = 10 ** places;
  return Math.round(n * f) / f;
}

function sortKey(r: PerformanceRow): string {
  return `${r.groupKey.monitorId ?? ""}|${r.groupKey.locationId ?? ""}|${r.groupKey.intervalStart ?? ""}`;
}
