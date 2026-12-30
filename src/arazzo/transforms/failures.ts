import { redactText } from "../redaction";
import { TransformInputError } from "./errors";
import { publicUrl } from "./inventoryExposure";
import { resultProject, resultUrl, type ResultContext } from "./resultLink";

interface ResultItem {
  id?: string;
  meta?: {
    call_id?: string;
    location_id?: string;
    start_time?: string;
    result_category?: string;
    result?: string;
    domain?: string;
    url?: string;
    http_code?: number | string;
    agent_type?: string;
    is_retry?: boolean;
    project_id?: string;
  };
}

export interface MonitorFailures {
  callId: string;
  /** The project its results say they belong to. */
  projectId?: string;
  projectName?: string;
  url?: string;
  domain?: string;
  agentType?: string;
  failCount: number;
  warningCount: number;
  firstSeen: string | null;
  lastSeen: string | null;
  /** The locations with the most results, up to MAX_LOCATIONS. */
  locations: { locationId: string; count: number }[];
  /** How many more locations had results. */
  otherLocations: number;
  httpCodes: Record<string, number>;
  /** Most frequent result message, if the API supplies one. */
  topResult: string | null;
  sampleResultIds: string[];
}

const MAX_LOCATIONS = 10;

/**
 * What one result category's read covers. A cut-off read keeps what the API returned first, so it only says how far
 * back it reached if the items really are newest first; `from` is null when they are not, or a time is unusable.
 */
function coverageOf(items: ResultItem[], truncated: boolean, window: { from?: string; to?: string }) {
  let from = truncated ? null : (window.from ?? null);
  if (truncated) {
    const times = items.map((i) => Date.parse(i.meta?.start_time ?? ""));
    if (times.length && times.every((t, n) => !Number.isNaN(t) && (n === 0 || t <= times[n - 1]))) {
      from = items[items.length - 1].meta!.start_time!;
    }
  }
  return { complete: !truncated, resultsRead: items.length, from, to: truncated && from === null ? null : (window.to ?? null) };
}

/**
 * Group recent FAIL/WARNING results by monitor so an on-call agent can see
 * what is failing, where, and how often — without the raw result list.
 */
export function summarizeFailures(args: Record<string, unknown>, ctx: ResultContext = {}) {
  const { failures, warnings, window } = args;
  const includeWarnings = args.includeWarnings !== false;
  const limit = typeof args.limit === "number" ? args.limit : 20;
  if (!Array.isArray(failures)) throw new TransformInputError("summarizeFailures: `failures` must be an array");
  if (!Array.isArray(warnings)) throw new TransformInputError("summarizeFailures: `warnings` must be an array");

  const byMonitor = new Map<string, MonitorFailures & { _locations: Map<string, number>; _results: Map<string, number> }>();
  const locations = new Set<string>();
  let failTotal = 0;
  let warningTotal = 0;

  const add = (item: ResultItem, kind: "fail" | "warning") => {
    const m = item.meta ?? {};
    const callId = m.call_id ?? "unknown";
    let entry = byMonitor.get(callId);
    if (!entry) {
      entry = {
        callId,
        ...resultProject(ctx, m.project_id),
        url: publicUrl(m.url),
        domain: m.domain,
        agentType: m.agent_type,
        failCount: 0,
        warningCount: 0,
        firstSeen: null,
        lastSeen: null,
        locations: [],
        otherLocations: 0,
        httpCodes: {},
        topResult: null,
        sampleResultIds: [],
        _locations: new Map(),
        _results: new Map(),
      };
      byMonitor.set(callId, entry);
    }
    if (!entry.projectId) Object.assign(entry, resultProject(ctx, m.project_id));
    if (kind === "fail") {
      entry.failCount++;
      failTotal++;
    } else {
      entry.warningCount++;
      warningTotal++;
    }
    if (m.start_time) {
      if (!entry.firstSeen || m.start_time < entry.firstSeen) entry.firstSeen = m.start_time;
      if (!entry.lastSeen || m.start_time > entry.lastSeen) entry.lastSeen = m.start_time;
    }
    if (m.location_id) {
      locations.add(m.location_id);
      entry._locations.set(m.location_id, (entry._locations.get(m.location_id) ?? 0) + 1);
    }
    if (m.http_code !== undefined && m.http_code !== null) {
      const code = String(m.http_code);
      entry.httpCodes[code] = (entry.httpCodes[code] ?? 0) + 1;
    }
    if (m.result) {
      const message = redactText(String(m.result));
      entry._results.set(message, (entry._results.get(message) ?? 0) + 1);
    }
    if (item.id && entry.sampleResultIds.length < 3 && kind === "fail") entry.sampleResultIds.push(item.id);
  };

  for (const f of failures as ResultItem[]) add(f, "fail");
  if (includeWarnings) for (const w of warnings as ResultItem[]) add(w, "warning");

  const monitors = [...byMonitor.values()]
    .map(({ _locations, _results, ...rest }) => ({
      ...rest,
      locations: [..._locations.entries()]
        .map(([locationId, count]) => ({ locationId, count }))
        .sort((a, b) => b.count - a.count || a.locationId.localeCompare(b.locationId))
        .slice(0, MAX_LOCATIONS),
      otherLocations: Math.max(0, _locations.size - MAX_LOCATIONS),
      topResult: [..._results.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null,
      sampleResultIds: rest.sampleResultIds.length ? rest.sampleResultIds : [],
      sampleResults: rest.sampleResultIds.map((resultId) => ({ resultId, resultUrl: resultUrl(ctx, resultId) })),
    }))
    .sort((a, b) => b.failCount - a.failCount || b.warningCount - a.warningCount || a.callId.localeCompare(b.callId));

  const range = (window ?? {}) as { from?: string; to?: string };
  const coverage = {
    fail: coverageOf(failures as ResultItem[], args.failuresTruncated === true, range),
    ...(includeWarnings ? { warning: coverageOf(warnings as ResultItem[], args.warningsTruncated === true, range) } : {}),
  };
  const cutOff = Object.values(coverage).filter((c) => !c.complete);
  const complete = cutOff.length === 0;
  const names = (match: (c: { complete: boolean; from: string | null }) => boolean) =>
    Object.entries(coverage)
      .filter(([, c]) => match(c))
      .map(([name]) => name.toUpperCase())
      .join(" and ");
  const cutOffNames = names((c) => !c.complete);
  const unknownRangeNames = names((c) => !c.complete && c.from === null);
  const partialNote =
    `PARTIAL: reading of ${cutOffNames} results stopped at the result limit, so results in the requested window may be ` +
    "missing. Counts for a category marked complete in coverage are exact; counts for a cut-off category are lower " +
    "bounds, not totals. Monitor and location lists and first and last seen times may be incomplete. " +
    (unknownRangeNames
      ? `The time range covered is unknown for ${unknownRangeNames} results. `
      : "coverage gives the oldest start time read, in the order the API returned the results. ");

  // `warningsFrom` only tells the warnings step where to start; it is not part of the window asked for.
  const { warningsFrom: _warningsFrom, ...askedWindow } = (window ?? {}) as Record<string, unknown>;

  return {
    window: window === undefined ? undefined : askedWindow,
    coverage: { complete, ...coverage },
    totals: {
      fail: failTotal,
      warning: includeWarnings ? warningTotal : 0,
      monitorsAffected: monitors.length,
      locationsAffected: locations.size,
      ...(complete ? {} : { partial: true }),
    },
    monitors: monitors.slice(0, limit),
    truncated: !complete || monitors.length > limit,
    note:
      (complete ? "" : partialNote) +
      (monitors.length
        ? "Use result_detail with a sampleResultId for evidence, and find_monitoring_resources with ids for names and schedules."
        : complete
          ? "No failing results in this window."
          : "No failing results among those read."),
  };
}
