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
   * includes it, marked with that workflow; a schedule reached both ways appears once per route.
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
  /** Workflows that include this monitor (monitors only). */
  workflows?: { id: string; name: string }[];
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
  const inheritedSchedulesOf = (id: string) =>
    workflowsOf(id).flatMap((w) => schedulesOf(w.id).map((s) => ({ ...s, viaWorkflowId: w.id, viaWorkflowName: w.name })));

  const all: ResourceMatch[] = [
    ...monitors.map((m): ResourceMatch => ({
      id: m.id,
      kind: m.kind === "http" ? "api" : m.kind === "browser" ? "www" : "mcp",
      name: m.name,
      url: m.url,
      method: m.method,
      tags: m.tags,
      schedules: [...schedulesOf(m.id), ...inheritedSchedulesOf(m.id)],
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

  return { total: matches.length, truncated: matches.length > limit, matches: matches.slice(0, limit) };
}
