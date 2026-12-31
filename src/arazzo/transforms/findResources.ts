import { TransformInputError } from "./errors";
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
  /**
   * Schedules this monitor or workflow is a target of. A monitor also lists the schedules of each workflow that
   * includes it, marked with that workflow; a schedule reached both ways appears once per route. This is
   * membership only: it does not show that the monitor ran.
   */
  schedules: {
    id: string;
    name: string;
    frequency?: number;
    regions: string[];
    locations: string[];
    viaWorkflowId?: string;
    viaWorkflowName?: string;
  }[];
  /** Set only when some inherited schedules were left out: the true flag and the full count of inherited entries. */
  inheritedSchedulesTruncated?: boolean;
  inheritedSchedulesTotal?: number;
  /** Workflows that include this monitor (monitors only). */
  workflows?: { id: string; name: string }[];
  /** Target ids (schedules only). */
  targetIds?: string[];
}

/** Limits on inherited schedule entries across one whole response, so many large workflows cannot flood it. */
const MAX_INHERITED_ENTRIES = 256;
const MAX_INHERITED_BYTES = 32 * 1024;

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
  const matches = all.filter(
    (r) =>
      (!filters.type || r.kind === filters.type) &&
      (!ids || ids.has(r.id)) &&
      (!q || r.name.toLowerCase().includes(q)) &&
      (!url || normalizeUrl(r.url) === url) &&
      (!filters.tag || r.tags.includes(filters.tag)),
  );
  matches.sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  addInheritedSchedules(matches.slice(0, limit), schedulesOf);

  return { total: matches.length, truncated: matches.length > limit, matches: matches.slice(0, limit) };
}

/**
 * Add to each monitor the schedules of the workflows that include it. The limits are shared by taking one entry per
 * monitor in turn, so a monitor in many workflows cannot leave the others looking unscheduled.
 */
function addInheritedSchedules(matches: ResourceMatch[], schedulesOf: (id: string) => ResourceMatch["schedules"]): void {
  const byWorkflow = new Map<string, ResourceMatch["schedules"]>();
  const inherited = matches.map((match) =>
    (match.workflows ?? []).flatMap((w) => {
      let entries = byWorkflow.get(w.id);
      if (!entries) {
        // Overlapping list pages can repeat a schedule.
        const unique = new Map(schedulesOf(w.id).map((s) => [s.id, s]));
        entries = [...unique.values()].map((s) => ({ ...s, viaWorkflowId: w.id, viaWorkflowName: w.name }));
        byWorkflow.set(w.id, entries);
      }
      return entries;
    }),
  );

  const taken = inherited.map(() => 0);
  let entriesLeft = MAX_INHERITED_ENTRIES;
  let bytesLeft = MAX_INHERITED_BYTES - 2; // the list's own brackets
  const longest = inherited.reduce((n, entries) => Math.max(n, entries.length), 0);
  fill: for (let turn = 0; turn < longest; turn++) {
    for (const [i, entries] of inherited.entries()) {
      if (turn >= entries.length) continue;
      const bytes = Buffer.byteLength(JSON.stringify(entries[turn])) + 1;
      if (!entriesLeft || bytes > bytesLeft) break fill;
      entriesLeft--;
      bytesLeft -= bytes;
      taken[i]++;
    }
  }

  matches.forEach((match, i) => {
    match.schedules = [...match.schedules, ...inherited[i].slice(0, taken[i])];
    if (taken[i] < inherited[i].length) {
      match.inheritedSchedulesTruncated = true;
      match.inheritedSchedulesTotal = inherited[i].length;
    }
  });
}
