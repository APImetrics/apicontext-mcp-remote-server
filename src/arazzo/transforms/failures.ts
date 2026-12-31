import { TransformInputError } from "./errors";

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
  };
}

export interface MonitorFailures {
  callId: string;
  url?: string;
  domain?: string;
  agentType?: string;
  failCount: number;
  warningCount: number;
  firstSeen: string | null;
  lastSeen: string | null;
  locations: { locationId: string; count: number }[];
  httpCodes: Record<string, number>;
  /** Most frequent result message, if the API supplies one. */
  topResult: string | null;
  /** Up to 3 FAIL results. */
  sampleResultIds: string[];
  /** Up to 3 WARNING results. */
  sampleWarningResultIds: string[];
}

/**
 * Group recent FAIL/WARNING results by monitor so an on-call agent can see
 * what is failing, where, and how often — without the raw result list.
 */
export function summarizeFailures(args: Record<string, unknown>) {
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
        url: m.url,
        domain: m.domain,
        agentType: m.agent_type,
        failCount: 0,
        warningCount: 0,
        firstSeen: null,
        lastSeen: null,
        locations: [],
        httpCodes: {},
        topResult: null,
        sampleResultIds: [],
        sampleWarningResultIds: [],
        _locations: new Map(),
        _results: new Map(),
      };
      byMonitor.set(callId, entry);
    }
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
    if (m.result) entry._results.set(m.result, (entry._results.get(m.result) ?? 0) + 1);
    if (item.id && entry.sampleResultIds.length < 3 && kind === "fail") entry.sampleResultIds.push(item.id);
    if (item.id && entry.sampleWarningResultIds.length < 3 && kind === "warning") entry.sampleWarningResultIds.push(item.id);
  };

  for (const f of failures as ResultItem[]) add(f, "fail");
  if (includeWarnings) for (const w of warnings as ResultItem[]) add(w, "warning");

  const monitors = [...byMonitor.values()]
    .map(({ _locations, _results, ...rest }) => ({
      ...rest,
      locations: [..._locations.entries()].map(([locationId, count]) => ({ locationId, count })).sort((a, b) => b.count - a.count),
      topResult: [..._results.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null,
      sampleResultIds: rest.sampleResultIds.length ? rest.sampleResultIds : [],
    }))
    .sort((a, b) => b.failCount - a.failCount || b.warningCount - a.warningCount || a.callId.localeCompare(b.callId));

  const returned = monitors.slice(0, limit);
  const hasSample = returned.some((m) => m.sampleResultIds.length || m.sampleWarningResultIds.length);

  return {
    window,
    totals: {
      fail: failTotal,
      warning: includeWarnings ? warningTotal : 0,
      monitorsAffected: monitors.length,
      locationsAffected: locations.size,
    },
    monitors: returned,
    truncated: monitors.length > limit,
    note: !monitors.length
      ? "No failing results in this window."
      : hasSample
        ? "Use result_detail with a sampleResultId or sampleWarningResultId for evidence, and find_monitoring_resources with ids for names and schedules."
        : "Use find_monitoring_resources with ids for names and schedules.",
  };
}
