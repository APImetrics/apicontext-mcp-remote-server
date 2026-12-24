import { TransformInputError } from "./errors";
import { publicUrl } from "./inventoryExposure";
import { normalizeMonitors, normalizeSchedules, normalizeUrl, normalizeWorkflows } from "./planner/inventory";

interface Filters {
  query?: string;
  url?: string;
  tag?: string;
  type?: "api" | "www" | "mcp" | "workflow" | "schedule";
  ids?: string[];
  limit?: number;
}

export interface ResourceMatch {
  id: string;
  kind: "api" | "www" | "mcp" | "workflow" | "schedule";
  name: string;
  url?: string;
  method?: string;
  tags: string[];
  /** Schedules this monitor or workflow is a target of. */
  schedules: { id: string; name: string; frequency?: number; regions: string[]; locations: string[] }[];
  /** Workflows that include this monitor (monitors only). */
  workflows?: { id: string; name: string }[];
  /** One path per schedule and containing workflow. Does not imply execution. */
  viaWorkflows?: { workflowId: string; scheduleId: string }[];
  viaWorkflowsTotal?: number;
  viaWorkflowsTruncated?: boolean;
  /** Target ids (schedules only). */
  targetIds?: string[];
}

/**
 * Filter the inventory down to the resources an agent asked about, with the
 * schedule/workflow membership it usually needs next. At least one filter is
 * required so this never degenerates into a full dump.
 */
export function findResources(args: Record<string, unknown>) {
  const filters = (args.filters ?? {}) as Filters;
  if (!filters.query && !filters.url && !filters.tag && !filters.ids?.length && !filters.type) {
    throw new TransformInputError(
      "Provide at least one filter: query (name substring), url, tag, type (api|www|mcp|workflow|schedule), or ids. To see what exists, call project_inventory or recent_failures first.",
    );
  }
  const monitors = normalizeMonitors(args.monitors);
  const workflows = normalizeWorkflows(args.workflows);
  const schedules = normalizeSchedules(args.schedules);
  const limit = filters.limit ?? 20;

  const schedulesOf = (id: string) =>
    schedules
      .filter((s) => s.targetIds.includes(id))
      .map((s) => ({ id: s.id, name: s.name, frequency: s.frequency, regions: s.regions, locations: s.locations }));
  const workflowsOf = (id: string) => workflows.filter((w) => w.callIds.includes(id)).map((w) => ({ id: w.id, name: w.name }));

  const all: ResourceMatch[] = [
    ...monitors.map((m): ResourceMatch => ({
      id: m.id,
      kind: m.kind === "http" ? "api" : m.kind === "browser" ? "www" : "mcp",
      name: m.name,
      url: m.url,
      method: m.method,
      tags: m.tags,
      schedules: schedulesOf(m.id),
      workflows: workflowsOf(m.id),
    })),
    ...workflows.map((w): ResourceMatch => ({ id: w.id, kind: "workflow", name: w.name, tags: w.tags, schedules: schedulesOf(w.id) })),
    ...schedules.map((s): ResourceMatch => ({ id: s.id, kind: "schedule", name: s.name, tags: s.tags, schedules: [], targetIds: s.targetIds })),
  ];

  const q = filters.query?.toLowerCase();
  const url = normalizeUrl(filters.url);
  const ids = filters.ids ? new Set(filters.ids) : undefined;
  const predicates: Record<string, (r: ResourceMatch) => boolean> = {};
  if (filters.type) predicates.type = r => r.kind === filters.type;
  if (ids) predicates.ids = r => ids.has(r.id);
  if (q) predicates.query = r => r.name.toLowerCase().includes(q);
  if (url) predicates.url = r => normalizeUrl(r.url) === url || normalizeUrl(publicUrl(r.url)) === url;
  if (filters.tag) predicates.tag = r => r.tags.includes(filters.tag!);
  const appliedFilters = Object.keys(predicates);
  const matches = all.filter(r => appliedFilters.every(k => predicates[k](r)));
  matches.sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));

  // Only suggest a filter when removing it alone yields a match. Never broaden the request automatically.
  const relax = matches.length ? undefined : appliedFilters.find(key =>
    all.some(r => appliedFilters.every(k => k === key || predicates[k](r))),
  );
  // Match on the stored URL, but never return its userinfo, query or fragment.
  const visible = matches.slice(0, limit).map((m) => (m.url === undefined ? m : { ...m, url: publicUrl(m.url) }));
  // Bound new path data across the entire response, independent of the match limit.
  let remainingPairs = 256;
  let remainingBytes = 32 * 1024 - 2;
  const targets = new Map<string, Set<string>>();
  for (const schedule of schedules) {
    if (!schedule.id) continue;
    const ids = targets.get(schedule.id) ?? new Set<string>();
    for (const id of schedule.targetIds) ids.add(id);
    targets.set(schedule.id, ids);
  }
  for (const match of visible) {
    if (!match.workflows) continue;
    const workflowIds = new Set(match.workflows.map(w => w.id).filter(Boolean));
    match.viaWorkflows = [];
    let total = 0;
    for (const [scheduleId, ids] of targets) {
      for (const workflowId of ids) {
        if (!workflowIds.has(workflowId)) continue;
        total++;
        if (!remainingPairs) continue;
        const path = { workflowId, scheduleId };
        const bytes = Buffer.byteLength(JSON.stringify(path)) + 1;
        if (bytes > remainingBytes) {
          remainingPairs = 0;
          continue;
        }
        match.viaWorkflows.push(path);
        remainingBytes -= bytes;
        remainingPairs--;
      }
    }
    match.viaWorkflowsTotal = total;
    match.viaWorkflowsTruncated = match.viaWorkflows.length < total;
  }
  return {
    total: matches.length, truncated: matches.length > limit, matches: visible, appliedFilters,
    ...(relax ? { nextStep: relax === "tag"
      ? "Check the tag spelling and case. Retry without the tag to see matches."
      : `Retry without the ${relax} filter to see matches.` } : {}),
  };
}
