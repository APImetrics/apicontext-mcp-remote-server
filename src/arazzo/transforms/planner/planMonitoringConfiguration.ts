/**
 * planMonitoringConfiguration — compare a desired demo monitoring setup with
 * the selected project's inventory and return an ordered, non-mutating action
 * manifest for an operator to review and apply.
 *
 * Pure and deterministic: the same desired state, project and inventory always
 * yield the same plan and planHash. It never deletes, never guesses between
 * ambiguous candidates, and never substitutes a fallback region or location.
 */
import { TransformInputError } from "../errors";
import { locationsForRegion, normalizeAgents, type AgentInventory } from "../agents";
import { publicUrl } from "../inventoryExposure";
import { canonicalJson, sha256Hex } from "./canonical";
import {
  normalizeMonitors,
  normalizeSchedules,
  normalizeUrl,
  normalizeWorkflows,
  type ExistingMonitor,
  type ExistingSchedule,
  type ExistingWorkflow,
  type Header,
} from "./inventory";
import type {
  ConfigurationPlan,
  DesiredState,
  Disposition,
  IdRef,
  Market,
  PlanAction,
  PlanIssue,
  ResourceType,
  RollbackEntry,
  Verification,
} from "./types";

export const HTTP_TAGS = ["standard_headers", "timeout:60", "full_dns"];
export const BROWSER_TAGS = ["standard_headers", "timeout:60", "browser_agent", "noredirect"];
export const AGENT_HEADER: Header = { key: "X-APIContext-Agent", value: "true" };
export const DEFAULTS = {
  frequencies: { httpSeconds: 300, browserSeconds: 1800, workflowSeconds: 1800 },
  workflow: { enabled: true, stopOnFailure: true },
  consistency: { enabled: false, frequencySeconds: 3600, locationIds: [] as string[], workflowMarketKeys: [] as string[] },
};
const HIGH_VOLUME_PER_DAY = 50_000;
/** What redacted output puts in place of a removed value; never part of a real target. */
const URL_PLACEHOLDER = /\[redacted\]|%5Bredacted%5D/i;
const SEND_FULL_URL = "Send the full URL as configured, including its whole path and any user info, query and fragment.";

const OPS = {
  http: { resourceType: "http_monitor", create: "create-call", update: "update-call", get: "get-call", del: "delete-call", param: "call_id", idPointer: "/id" },
  browser: { resourceType: "browser_monitor", create: "create-browser-monitor", update: "update-browser-monitor", get: "read-browser-monitor", del: "delete-browser-monitor", param: "monitor_id", idPointer: "/id" },
  workflow: { resourceType: "workflow", create: "create-workflow", update: "update-workflow", get: "get-workflow", del: "delete-workflow", param: "workflow_id", idPointer: "/id" },
  schedule: { resourceType: "schedule", create: "create-schedule", update: "update-schedule", get: "get-schedule", del: "delete-schedule", param: "schedule_id", idPointer: "/meta/id" },
} as const;
type Kind = keyof typeof OPS;

/** A planned resource action plus the internal facts needed to reference it. */
interface Planned {
  kind: Kind;
  action: PlanAction;
  existingId?: string;
}

export async function planMonitoringConfiguration(args: Record<string, unknown>): Promise<ConfigurationPlan> {
  const desired = normalizeDesired(args.desired);
  if (typeof args.projectId !== "string" || !args.projectId) {
    throw new TransformInputError("planMonitoringConfiguration: `projectId` must be a non-empty string");
  }
  const projectId = args.projectId;
  const monitors = normalizeMonitors(args.monitors);
  const workflows = normalizeWorkflows(args.workflows);
  const schedules = normalizeSchedules(args.schedules);
  const agents = normalizeAgents(args.agents);

  const conflicts: PlanIssue[] = [];
  const warnings: PlanIssue[] = [];
  const inventoryFingerprint = await fingerprint(monitors, workflows, schedules, agents);
  const planHash = await sha256Hex(canonicalJson({ desiredState: desired, projectId, inventoryFingerprint }));

  const structural = validateStructure(desired);
  if (structural.length) {
    conflicts.push(...structural);
    return finalize({ desired, projectId, inventoryFingerprint, planHash, planned: [], conflicts, warnings });
  }
  const coverage = validateCoverage(desired, agents, conflicts);

  const planner = new Planner(desired, projectId, monitors, workflows, schedules, warnings);
  const planned: Planned[] = [];

  // Phase 1 — paired HTTP + browser monitors, in submitted market/journey order.
  const httpByMarket = new Map<string, Planned[]>();
  const browserByMarket = new Map<string, Planned[]>();
  for (const market of desired.markets) {
    const http: Planned[] = [];
    const browser: Planned[] = [];
    for (const journey of market.journeys) {
      http.push(planner.monitor("http", market, journey));
      browser.push(planner.monitor("browser", market, journey));
    }
    planned.push(...interleave(http, browser));
    httpByMarket.set(market.key, http);
    browserByMarket.set(market.key, browser);
  }

  // Phase 2 — one ordered, HTTP-only workflow per market.
  const workflowByMarket = new Map<string, Planned>();
  if (desired.workflow.enabled) {
    for (const market of desired.markets) {
      const wf = planner.workflow(market, httpByMarket.get(market.key)!);
      workflowByMarket.set(market.key, wf);
      planned.push(wf);
    }
  }

  // Phase 3 — regional schedules per market.
  const f = desired.frequencies;
  for (const market of desired.markets) {
    const cov = coverage.get(market.key)!;
    const apiBlock = cov.api.length ? undefined : `no API agents serve region ${market.region}`;
    const wwwBlock = cov.www.length ? undefined : `no browser agents serve region ${market.region}`;
    planned.push(
      planner.schedule({
        logicalKey: `${market.key}_http`, short: "schedule_http", phase: 3,
        name: `[${market.key}] ${desired.brand} — HTTP schedule`, frequency: f.httpSeconds,
        regions: [market.region], locations: [], deps: httpByMarket.get(market.key)!,
        estimatedLocations: cov.api.length, blockedReason: apiBlock,
      }),
      planner.schedule({
        logicalKey: `${market.key}_browser`, short: "schedule_browser", phase: 3,
        name: `[${market.key}] ${desired.brand} — Browser schedule`, frequency: f.browserSeconds,
        regions: [market.region], locations: [], deps: browserByMarket.get(market.key)!,
        estimatedLocations: cov.www.length, blockedReason: wwwBlock,
      }),
    );
    if (desired.workflow.enabled) {
      planned.push(
        planner.schedule({
          logicalKey: `${market.key}_workflow`, short: "schedule_workflow", phase: 3,
          name: `[${market.key}] ${desired.brand} — Workflow schedule`, frequency: f.workflowSeconds,
          regions: [market.region], locations: [], deps: [workflowByMarket.get(market.key)!],
          estimatedLocations: cov.api.length, blockedReason: apiBlock,
        }),
      );
    }
  }

  // Phase 4 — fixed-location consistency schedule over the selected market workflows.
  const c = desired.consistency;
  if (c.enabled) {
    const deps = c.workflowMarketKeys.map((k) => workflowByMarket.get(k)).filter((p): p is Planned => Boolean(p));
    const blocked = conflicts.some((x) => x.logicalKey === "consistency");
    planned.push(
      planner.schedule({
        logicalKey: "consistency", short: "schedule_consistency", phase: 4,
        name: `${desired.brand} — Consistency schedule`, frequency: c.frequencySeconds,
        regions: [], locations: [...c.locationIds], deps,
        estimatedLocations: c.locationIds.length,
        blockedReason: blocked || deps.length === 0 ? "the consistency configuration is invalid (see conflicts)" : undefined,
      }),
    );
  }

  return finalize({ desired, projectId, inventoryFingerprint, planHash, planned, conflicts, warnings });
}

// ── Resource planning ───────────────────────────────────────────────────────

class Planner {
  constructor(
    private readonly desired: DesiredState,
    private readonly projectId: string,
    private readonly monitors: ExistingMonitor[],
    private readonly workflows: ExistingWorkflow[],
    private readonly schedules: ExistingSchedule[],
    private readonly warnings: PlanIssue[],
  ) {}

  monitor(kind: "http" | "browser", market: Market, journey: Market["journeys"][number]): Planned {
    const logicalKey = `${market.key}_${journey.key}`;
    const label = kind === "http" ? "HTTP" : "browser";
    const name = `[${market.key}] ${this.desired.brand} — ${journey.label} (${label})`;
    const url = journey.url;
    const pool = this.monitors.filter((m) => m.kind === kind);
    const sameName = pool.filter((m) => m.name === name);
    const sameUrl = pool.filter((m) => normalizeUrl(m.url) === normalizeUrl(url));

    const expect =
      kind === "http"
        ? { "/meta/name": name, "/request/url": url, "/request/method": "GET" }
        : { "/meta/name": name, "/setup/url": url };
    const base = { kind, short: kind, phase: 1 as const, logicalKey, deps: [] as Planned[], expect };

    if (sameName.length > 1) {
      return this.unresolved(base, "conflict", `${sameName.length} existing ${label} monitors are named "${name}"`, sameName.map((m) => m.id));
    }
    const existing = sameName[0];
    if (existing?.projectId && existing.projectId !== this.projectId) {
      return this.unresolved(base, "conflict", `"${name}" belongs to project ${existing.projectId}`, [existing.id]);
    }
    if (URL_PLACEHOLDER.test(url)) {
      return this.unresolved(base, "conflict", `The URL for "${name}" contains a redaction placeholder. ${SEND_FULL_URL}`);
    }
    const diffs = existing ? monitorDiffs(kind, existing, url) : undefined;
    if (existing && diffs!.length === 0) {
      return this.resolved(base, "reuse", { existing, reason: `Existing ${label} monitor ${existing.id} already matches.` });
    }
    // Shown URLs replace credential-looking path segments; that word must never be written as a path, in a path
    // segment or as one (a query string does not hide it, so the pathname is checked).
    const decodedPath = new URL(url).pathname.replace(/%[0-9a-f]{2}/gi, (c) => String.fromCharCode(parseInt(c.slice(1), 16)));
    if (/\/redacted(\/|$)/i.test(decodedPath)) {
      return this.unresolved(base, "conflict", `The URL for "${name}" has a redacted path segment. ${SEND_FULL_URL}`, existing ? [existing.id] : undefined);
    }
    if (sameUrl.length > 1) {
      return this.unresolved(base, "conflict", `${sameUrl.length} existing ${label} monitors target ${url}`, sameUrl.map((m) => m.id));
    }
    if (existing) {
      if (leavesOutStoredDetail(existing.url, url)) {
        return this.unresolved(base, "conflict", `Updating "${name}" would remove part of its stored URL. ${SEND_FULL_URL}`, [existing.id]);
      }
      return this.resolved(base, "update", {
        existing,
        body: kind === "http" ? httpUpdateBody(existing, name, url) : browserUpdateBody(existing, name, url),
        restore: kind === "http" ? httpRestoreBody(existing) : browserRestoreBody(existing),
        before: monitorBefore(existing),
        reason: `Existing ${label} monitor ${existing.id} differs: ${diffs!.join(", ")}.`,
      });
    }
    if (sameUrl.length === 1) {
      this.warnings.push({
        code: "SAME_URL_EXISTS",
        logicalKey,
        message: `Existing ${label} monitor ${sameUrl[0].id} ("${sameUrl[0].name}") already targets ${url}; a new monitor will be created.`,
        candidates: [sameUrl[0].id],
      });
    }
    const fuller = pool.filter((m) => m.url !== undefined && !sameUrl.includes(m) && leavesOutStoredDetail(m.url, url) && queryEmptyOrEqual(m.url, url));
    if (fuller.length) {
      this.warnings.push({
        code: "FULLER_URL_EXISTS",
        logicalKey,
        message: `An existing ${label} monitor targets ${url} with more URL detail than was sent; a new monitor will be created without it. ${SEND_FULL_URL}`,
        candidates: fuller.map((m) => m.id),
      });
    }
    return this.resolved(base, "create", {
      body:
        kind === "http"
          ? { meta: { name, tags: [...HTTP_TAGS] }, request: { method: "GET", url, headers: [{ ...AGENT_HEADER }] } }
          : { name, url, tags: [...BROWSER_TAGS] },
      reason: `Create ${label} monitor for ${journey.label} (${market.name}).`,
    });
  }

  workflow(market: Market, httpMonitors: Planned[]): Planned {
    const logicalKey = market.key;
    const name = `[${market.key}] ${this.desired.brand} — Journey workflow`;
    const stopOnFailure = this.desired.workflow.stopOnFailure;
    const refs = httpMonitors.map(refOf);
    const base = { kind: "workflow" as const, short: "workflow", phase: 2 as const, logicalKey, deps: httpMonitors };
    if (refs.some((r) => r === null)) {
      return this.unresolved({ ...base, expect: {} }, "blocked", "One or more of its HTTP monitors is in conflict or blocked.");
    }
    const callIds = refs as IdRef[];
    const expect = { "/meta/name": name, "/workflow/call_ids": callIds, "/workflow/stop_on_failure": stopOnFailure };
    const b = { ...base, expect };

    const sameName = this.workflows.filter((w) => w.name === name);
    if (sameName.length > 1) {
      return this.unresolved(b, "conflict", `${sameName.length} existing workflows are named "${name}"`, sameName.map((w) => w.id));
    }
    const existing = sameName[0];
    const body = { meta: { name, ...(existing ? { tags: existing.tags } : {}) }, workflow: { call_ids: callIds, stop_on_failure: stopOnFailure } };
    if (existing) {
      const diffs: string[] = [];
      if (!sameSequence(callIds, existing.callIds)) diffs.push("call_ids");
      if (existing.stopOnFailure !== stopOnFailure) diffs.push("stop_on_failure");
      if (!diffs.length) return this.resolved(b, "reuse", { existing, reason: `Existing workflow ${existing.id} already matches.` });
      return this.resolved(b, "update", {
        existing,
        body,
        restore: { meta: { name: existing.name, tags: existing.tags }, workflow: { call_ids: existing.callIds, stop_on_failure: existing.stopOnFailure } },
        before: { id: existing.id, name: existing.name, callIds: existing.callIds, stopOnFailure: existing.stopOnFailure },
        reason: `Existing workflow ${existing.id} differs: ${diffs.join(", ")}.`,
      });
    }
    return this.resolved(b, "create", { body, reason: `Create the ordered HTTP journey workflow for ${market.name}.` });
  }

  schedule(o: {
    logicalKey: string;
    short: string;
    phase: 3 | 4;
    name: string;
    frequency: number;
    regions: string[];
    locations: string[];
    deps: Planned[];
    estimatedLocations: number;
    blockedReason?: string;
  }): Planned {
    const refs = o.deps.map(refOf);
    const base = { kind: "schedule" as const, short: o.short, phase: o.phase, logicalKey: o.logicalKey, deps: o.deps };
    if (o.blockedReason) return this.unresolved({ ...base, expect: {} }, "blocked", `Cannot schedule: ${o.blockedReason}.`);
    if (refs.some((r) => r === null)) {
      return this.unresolved({ ...base, expect: {} }, "blocked", "One or more of its targets is in conflict or blocked.");
    }
    const targets = refs as IdRef[];
    const body = { name: o.name, frequency: o.frequency, targets, regions: o.regions, locations: o.locations };
    const expect = {
      "/meta/name": o.name,
      "/schedule/frequency": o.frequency,
      "/schedule/target_ids": targets,
      "/schedule/regions": o.regions,
      "/schedule/locations": o.locations,
    };
    const b = { ...base, expect };
    const perDay = Math.round((86_400 / o.frequency) * targets.length * o.estimatedLocations);

    const sameName = this.schedules.filter((s) => s.name === o.name);
    if (sameName.length > 1) {
      return this.unresolved(b, "conflict", `${sameName.length} existing schedules are named "${o.name}"`, sameName.map((s) => s.id));
    }
    const existing = sameName[0];
    let result: Planned;
    if (existing) {
      const diffs: string[] = [];
      if (existing.frequency !== o.frequency) diffs.push("frequency");
      if (!sameSet(targets, existing.targetIds)) diffs.push("targets");
      if (!sameSet(o.regions, existing.regions)) diffs.push("regions");
      if (!sameSet(o.locations, existing.locations)) diffs.push("locations");
      result = diffs.length
        ? this.resolved(b, "update", {
            existing,
            body,
            restore: { name: existing.name, frequency: existing.frequency, targets: existing.targetIds, regions: existing.regions, locations: existing.locations },
            before: { id: existing.id, name: existing.name, frequency: existing.frequency, targetIds: existing.targetIds, regions: existing.regions, locations: existing.locations },
            reason: `Existing schedule ${existing.id} differs: ${diffs.join(", ")}.`,
          })
        : this.resolved(b, "reuse", { existing, reason: `Existing schedule ${existing.id} already matches.` });
    } else {
      result = this.resolved(b, "create", {
        body,
        reason: o.locations.length
          ? `Run the selected workflows every ${o.frequency}s from ${o.locations.length} fixed locations.`
          : `Run ${targets.length} target(s) every ${o.frequency}s from region ${o.regions.join(", ")}.`,
      });
    }
    result.action.estimatedExecutionsPerDay = perDay;
    return result;
  }

  /** create / update / reuse. */
  private resolved(
    b: { kind: Kind; short: string; phase: PlanAction["phase"]; logicalKey: string; deps: Planned[]; expect: Record<string, unknown> },
    disposition: "create" | "update" | "reuse",
    o: { existing?: { id: string }; body?: unknown; restore?: unknown; before?: unknown; reason: string },
  ): Planned {
    const ops = OPS[b.kind];
    const actionId = `${disposition}_${b.short}_${b.logicalKey}`;
    const existingId = o.existing?.id;
    const selfRef: IdRef = disposition === "create" ? { $actionRef: actionId, pointer: ops.idPointer } : existingId!;
    const verification: Verification = { operationId: ops.get, pathParameters: { [ops.param]: selfRef }, expect: b.expect };
    const action: PlanAction = {
      actionId,
      phase: b.phase,
      disposition,
      resourceType: ops.resourceType as ResourceType,
      logicalKey: b.logicalKey,
      operationId: disposition === "create" ? ops.create : disposition === "update" ? ops.update : null,
      dependsOn: b.deps.map((d) => d.action.actionId),
      pathParameters: disposition === "update" ? { [ops.param]: existingId! } : {},
      requestBody: disposition === "reuse" ? null : (o.body ?? null),
      before: o.before ?? null,
      verification,
      rollback:
        disposition === "create"
          ? { kind: "delete", operationId: ops.del, pathParameters: { [ops.param]: selfRef }, note: "Delete the resource this action created." }
          : disposition === "update"
            ? { kind: "restore", operationId: ops.update, pathParameters: { [ops.param]: existingId! }, requestBody: o.restore, note: "Restore the configuration recorded in `before`." }
            : null,
      reason: o.reason,
    };
    return { kind: b.kind, action, existingId };
  }

  /** conflict / blocked: no operation, nothing can reference it. */
  private unresolved(
    b: { kind: Kind; short: string; phase: PlanAction["phase"]; logicalKey: string; deps: Planned[]; expect: Record<string, unknown> },
    disposition: "conflict" | "blocked",
    reason: string,
    candidates?: string[],
  ): Planned {
    const action: PlanAction = {
      actionId: `${disposition}_${b.short}_${b.logicalKey}`,
      phase: b.phase,
      disposition,
      resourceType: OPS[b.kind].resourceType as ResourceType,
      logicalKey: b.logicalKey,
      operationId: null,
      dependsOn: b.deps.map((d) => d.action.actionId),
      pathParameters: {},
      requestBody: null,
      before: candidates ? { candidates } : null,
      verification: null,
      rollback: null,
      reason,
    };
    return { kind: b.kind, action };
  }
}

/** Reference a planned resource: an action ref for creates, a literal id otherwise, null if unresolved. */
function refOf(p: Planned): IdRef | null {
  if (p.action.disposition === "create") return { $actionRef: p.action.actionId, pointer: OPS[p.kind].idPointer };
  return p.existingId ?? null;
}

// ── Validation ──────────────────────────────────────────────────────────────

function normalizeDesired(raw: unknown): DesiredState {
  const fail = (m: string): never => {
    throw new TransformInputError(`planMonitoringConfiguration: ${m}`);
  };
  if (!raw || typeof raw !== "object") fail("`desired` must be an object");
  const d = raw as Record<string, any>;
  if (typeof d.brand !== "string" || !d.brand.trim()) fail("`desired.brand` must be a non-empty string");
  if (!Array.isArray(d.markets) || d.markets.length === 0) fail("`desired.markets` must be a non-empty array");
  const markets: Market[] = d.markets.map((m: any, i: number) => {
    if (!m || typeof m.key !== "string" || typeof m.region !== "string" || !Array.isArray(m.journeys)) {
      fail(`market ${i} must have key, region and journeys`);
    }
    return {
      key: m.key,
      name: typeof m.name === "string" ? m.name : m.key,
      region: m.region,
      journeys: m.journeys.map((j: any, k: number) => {
        if (!j || typeof j.key !== "string" || typeof j.label !== "string" || typeof j.url !== "string") {
          fail(`market ${m.key} journey ${k} must have key, label and url`);
        }
        return { key: j.key, label: j.label, url: j.url };
      }),
    };
  });
  return {
    brand: d.brand.trim(),
    markets,
    frequencies: { ...DEFAULTS.frequencies, ...(d.frequencies ?? {}) },
    workflow: { ...DEFAULTS.workflow, ...(d.workflow ?? {}) },
    consistency: {
      ...DEFAULTS.consistency,
      ...(d.consistency ?? {}),
      locationIds: [...(d.consistency?.locationIds ?? [])],
      workflowMarketKeys: [...(d.consistency?.workflowMarketKeys ?? [])],
    },
  };
}

/** Problems that make the whole desired state unusable (no actions are planned). */
function validateStructure(d: DesiredState): PlanIssue[] {
  const issues: PlanIssue[] = [];
  const marketKeys = new Set<string>();
  for (const m of d.markets) {
    if (marketKeys.has(m.key)) issues.push({ code: "DUPLICATE_MARKET_KEY", logicalKey: m.key, message: `Market key "${m.key}" is used more than once.` });
    marketKeys.add(m.key);
    if (m.journeys.length === 0) issues.push({ code: "NO_JOURNEYS", logicalKey: m.key, message: `Market "${m.key}" has no journeys.` });
    const journeyKeys = new Set<string>();
    for (const j of m.journeys) {
      if (journeyKeys.has(j.key)) {
        issues.push({ code: "DUPLICATE_JOURNEY_KEY", logicalKey: `${m.key}_${j.key}`, message: `Journey key "${j.key}" is repeated in market "${m.key}".` });
      }
      journeyKeys.add(j.key);
      if (!isHttpsUrl(j.url)) {
        issues.push({ code: "INVALID_URL", logicalKey: `${m.key}_${j.key}`, message: `Journey URL "${j.url}" must be an absolute https:// URL.` });
      }
    }
  }
  for (const [name, v] of Object.entries(d.frequencies)) {
    if (!Number.isInteger(v) || v <= 0) issues.push({ code: "INVALID_FREQUENCY", message: `frequencies.${name} must be a positive integer.` });
  }
  if (d.consistency.enabled && (!Number.isInteger(d.consistency.frequencySeconds) || d.consistency.frequencySeconds <= 0)) {
    issues.push({ code: "INVALID_FREQUENCY", message: "consistency.frequencySeconds must be a positive integer." });
  }
  return issues;
}

/** Region and location support against the visible agent inventory. */
function validateCoverage(d: DesiredState, agents: AgentInventory, conflicts: PlanIssue[]) {
  const coverage = new Map<string, { api: string[]; www: string[] }>();
  for (const m of d.markets) {
    const api = locationsForRegion(agents, m.region, "api");
    const www = locationsForRegion(agents, m.region, "www");
    coverage.set(m.key, { api, www });
    if (!api.length) {
      conflicts.push({ code: "REGION_UNSUPPORTED", logicalKey: m.key, message: `No API agents in this project serve ${m.region} (market "${m.key}").` });
    }
    if (!www.length) {
      conflicts.push({ code: "REGION_UNSUPPORTED_BROWSER", logicalKey: m.key, message: `No browser agents in this project serve ${m.region} (market "${m.key}").` });
    }
  }

  const c = d.consistency;
  if (c.enabled) {
    const add = (code: string, message: string, candidates?: string[]) =>
      conflicts.push({ code, logicalKey: "consistency", message, ...(candidates ? { candidates } : {}) });
    if (!d.workflow.enabled) add("CONSISTENCY_REQUIRES_WORKFLOWS", "The consistency schedule targets workflows, but workflows are disabled.");
    const unique = [...new Set(c.locationIds)];
    if (unique.length !== c.locationIds.length) add("DUPLICATE_LOCATION", "consistency.locationIds contains duplicates.");
    if (unique.length < 2) add("CONSISTENCY_LOCATIONS", "The consistency schedule needs at least two distinct location ids.");
    const unknown = unique.filter((id) => !agents.locations.has(id));
    if (unknown.length) add("LOCATION_UNKNOWN", `Location ids not in this project's agent inventory: ${unknown.join(", ")}.`, unknown);
    const wrongType = unique.filter((id) => agents.locations.has(id) && agents.locations.get(id)!.type !== "api");
    if (wrongType.length) add("LOCATION_INCOMPATIBLE", `Locations that cannot run HTTP workflows: ${wrongType.join(", ")}.`, wrongType);
    if (c.workflowMarketKeys.length === 0) add("CONSISTENCY_NO_WORKFLOWS", "consistency.workflowMarketKeys is empty.");
    const badKeys = c.workflowMarketKeys.filter((k) => !d.markets.some((m) => m.key === k));
    if (badKeys.length) add("UNKNOWN_MARKET_KEY", `consistency.workflowMarketKeys references unknown markets: ${badKeys.join(", ")}.`, badKeys);
  }
  return coverage;
}

// ── Assembly ────────────────────────────────────────────────────────────────

function finalize(o: {
  desired: DesiredState;
  projectId: string;
  inventoryFingerprint: string;
  planHash: string;
  planned: Planned[];
  conflicts: PlanIssue[];
  warnings: PlanIssue[];
}): ConfigurationPlan {
  const resourceActions = o.planned.map((p) => p.action);
  const verifyActions: PlanAction[] = resourceActions
    .filter((a) => a.verification)
    .map((a) => ({
      actionId: `verify_${a.actionId.slice(a.disposition.length + 1)}`,
      phase: 5,
      disposition: "verify" as Disposition,
      resourceType: a.resourceType,
      logicalKey: a.logicalKey,
      operationId: a.verification!.operationId,
      dependsOn: [a.actionId],
      pathParameters: a.verification!.pathParameters,
      requestBody: null,
      before: null,
      verification: a.verification,
      rollback: null,
      reason: `Read back the ${a.resourceType.replace("_", " ")} and compare the expected fields.`,
    }));
  const actions = [...resourceActions, ...verifyActions].sort((a, b) => a.phase - b.phase);

  const estimatedExecutionsPerDay = resourceActions.reduce((n, a) => n + (a.estimatedExecutionsPerDay ?? 0), 0);
  if (estimatedExecutionsPerDay > HIGH_VOLUME_PER_DAY) {
    o.warnings.push({ code: "HIGH_VOLUME", message: `An estimated ${estimatedExecutionsPerDay} executions per day; confirm this is intended.` });
  }

  const counts = { create: 0, update: 0, reuse: 0, conflict: 0, blocked: 0 };
  for (const a of resourceActions) if (a.disposition in counts) counts[a.disposition as keyof typeof counts]++;
  const status: ConfigurationPlan["status"] =
    o.conflicts.length || counts.conflict || counts.blocked ? "blocked" : counts.update || o.warnings.length ? "needs_review" : "ready";

  const rollbackInventory: RollbackEntry[] = resourceActions
    .filter((a) => a.rollback)
    .map((a) => ({
      actionId: a.actionId,
      resourceType: a.resourceType,
      logicalKey: a.logicalKey,
      kind: a.rollback!.kind,
      operationId: a.rollback!.operationId,
      pathParameters: a.rollback!.pathParameters,
    }));

  const summary =
    `${status.toUpperCase()}: ${counts.create} create, ${counts.update} update, ${counts.reuse} reuse, ` +
    `${counts.conflict} conflict, ${counts.blocked} blocked across ${o.desired.markets.length} market(s); ` +
    `~${estimatedExecutionsPerDay} executions/day once applied. ` +
    "This is a plan for operator review — nothing has been configured.";

  return {
    planVersion: "1",
    planHash: o.planHash,
    status,
    summary,
    projectId: o.projectId,
    estimatedExecutionsPerDay,
    desiredState: o.desired,
    inventoryFingerprint: o.inventoryFingerprint,
    actions,
    conflicts: o.conflicts,
    warnings: o.warnings,
    rollbackInventory,
  };
}

async function fingerprint(
  monitors: ExistingMonitor[],
  workflows: ExistingWorkflow[],
  schedules: ExistingSchedule[],
  agents: AgentInventory,
): Promise<string> {
  const lines = [
    // Content as well as last_update, so a change is caught even if the timestamp is missing. Header values and URL
    // credentials are left out: the hash is returned to the client and must not be a way to test guesses at them.
    ...monitors.map(
      (m) =>
        `monitor:${m.id}:${m.lastUpdate ?? ""}:${canonicalJson([m.name, publicUrl(m.url), m.method, [...m.tags].sort(), m.headers.map((h) => h.key).sort()])}`,
    ),
    ...workflows.map((w) => `workflow:${w.id}:${w.lastUpdate ?? ""}`),
    ...schedules.map((s) => `schedule:${s.id}:${s.lastUpdate ?? ""}`),
    ...[...agents.locations.values()].map((a) => `agent:${a.id}:${a.type}:${a.country ?? ""}`),
  ].sort();
  return sha256Hex(lines.join("\n"));
}

// ── Small helpers ───────────────────────────────────────────────────────────

function monitorDiffs(kind: "http" | "browser", m: ExistingMonitor, url: string): string[] {
  const diffs: string[] = [];
  if (normalizeUrl(m.url) !== normalizeUrl(url)) diffs.push("url");
  const required = kind === "http" ? HTTP_TAGS : BROWSER_TAGS;
  const missing = required.filter((t) => !m.tags.includes(t));
  if (missing.length) diffs.push(`tags (missing ${missing.join(", ")})`);
  if (kind === "http") {
    if ((m.method ?? "GET") !== "GET") diffs.push("method");
    const h = m.headers.find((x) => x.key.toLowerCase() === AGENT_HEADER.key.toLowerCase());
    if (!h || h.value !== AGENT_HEADER.value) diffs.push(`header ${AGENT_HEADER.key}`);
  }
  return diffs;
}

/**
 * Whether `url` is the form of `stored` with user info, query or fragment left out while `stored` holds it, so
 * writing `url` over `stored` would lose that part.
 */
function leavesOutStoredDetail(stored: string | undefined, url: string): boolean {
  if (stored === undefined) return false;
  const shown = normalizeUrl(publicUrl(stored));
  if (shown === undefined || shown !== normalizeUrl(publicUrl(url))) return false;
  const s = new URL(stored.trim());
  const t = new URL(url.trim());
  return Boolean((s.username && !t.username) || (s.password && !t.password) || (s.search && !t.search) || (s.hash && !t.hash));
}

/** Whether `url` carries no query or the same query as `stored`. Only call after `leavesOutStoredDetail` returned true. */
function queryEmptyOrEqual(stored: string, url: string): boolean {
  const sent = new URL(url.trim()).search;
  return !sent || new URL(stored.trim()).search === sent;
}

function httpUpdateBody(m: ExistingMonitor, name: string, url: string) {
  const headers = m.headers.filter((h) => h.key.toLowerCase() !== AGENT_HEADER.key.toLowerCase()).concat({ ...AGENT_HEADER });
  return { meta: { name, tags: union(m.tags, HTTP_TAGS) }, request: { method: "GET", url, headers } };
}

function httpRestoreBody(m: ExistingMonitor) {
  return { meta: { name: m.name, tags: m.tags }, request: { method: m.method ?? "GET", url: m.url, headers: m.headers } };
}

function browserUpdateBody(m: ExistingMonitor, name: string, url: string) {
  return { meta: { name, tags: union(m.tags, BROWSER_TAGS) }, setup: { url } };
}

function browserRestoreBody(m: ExistingMonitor) {
  return { meta: { name: m.name, tags: m.tags }, setup: { url: m.url } };
}

function monitorBefore(m: ExistingMonitor) {
  return { id: m.id, name: m.name, url: m.url, method: m.method, tags: m.tags, headers: m.headers };
}

function union(a: string[], b: string[]): string[] {
  return [...a, ...b.filter((x) => !a.includes(x))];
}

function sameSequence(refs: IdRef[], ids: string[]): boolean {
  return refs.length === ids.length && refs.every((r, i) => typeof r === "string" && r === ids[i]);
}

function sameSet(refs: IdRef[], ids: string[]): boolean {
  if (refs.some((r) => typeof r !== "string")) return false;
  const a = [...(refs as string[])].sort();
  const b = [...ids].sort();
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

function interleave<T>(a: T[], b: T[]): T[] {
  return a.flatMap((x, i) => [x, b[i]]);
}

function isHttpsUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && Boolean(u.hostname);
  } catch {
    return false;
  }
}
