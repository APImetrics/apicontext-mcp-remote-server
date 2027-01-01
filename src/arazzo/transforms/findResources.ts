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

/** The text result is cut off at this many characters. */
const TEXT_LIMIT = 20_000;
/**
 * Ceilings on inherited schedule entries across one whole response. They are low so that the entries do not push other
 * matches out of the text result.
 */
const MAX_INHERITED_ENTRIES = 48;
const MAX_INHERITED_BYTES = 8 * 1024;
/** As printed in the text result: each line gains the entry's nesting indent (10), then a comma and newline (2). */
function printedBytes(entry: ResourceMatch["schedules"][number]): { bytes: number; chars: number } {
  const printed = JSON.stringify(entry, null, 2);
  const added = 10 * printed.split("\n").length + 2;
  return { bytes: Buffer.byteLength(printed) + added, chars: printed.length + added };
}
/** No inherited entry serializes smaller than this, its separating comma included. */
const MIN_ENTRY_BYTES = printedBytes({ id: "", name: "", regions: [], locations: [], viaWorkflowId: "", viaWorkflowName: "" }).bytes;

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
 * monitor in turn, so a monitor in many workflows does not use them up before the others get a turn. When more
 * monitors match than the limits cover, some get none and are marked as truncated.
 */
function addInheritedSchedules(matches: ResourceMatch[], schedulesOf: (id: string) => ResourceMatch["schedules"]): void {
  const byWorkflow = new Map<string, ResourceMatch["schedules"]>();
  const inherited = matches.map((match) => {
    // Overlapping list pages can repeat a workflow too.
    const perWorkflow = [...new Map((match.workflows ?? []).map((w) => [w.id, w])).values()].map((w) => {
      let entries = byWorkflow.get(w.id);
      if (!entries) {
        // Overlapping list pages can repeat a schedule.
        const unique = new Map(schedulesOf(w.id).map((s) => [s.id, s]));
        entries = [...unique.values()].map((s) => ({ ...s, viaWorkflowId: w.id, viaWorkflowName: w.name }));
        byWorkflow.set(w.id, entries);
      }
      return entries;
    });
    return Array.from({ length: Math.max(0, ...perWorkflow.map((l) => l.length)) }, (_, turn) => perWorkflow.flatMap((l) => l[turn] ?? [])).flat();
  });

  // The rest of the response takes up text too, so a large one leaves less for inherited entries.
  let room = Infinity; // in characters, as the text cut-off counts them
  const lists = inherited.filter((entries) => entries.length).length;
  if (lists) {
    const base = JSON.stringify({ results: { total: 9999, truncated: true, matches } }, null, 2).length;
    const reserve = 110 * lists; // the two truncation flags on each monitor
    // With several matches, entries only get the room left, so they cannot push a match out. A single match has none to push out.
    if (matches.length > 1) room = Math.max(0, TEXT_LIMIT - base - reserve);
    else if (base < TEXT_LIMIT) room = Math.max(1024, TEXT_LIMIT - base - reserve);
  }

  const kept = inherited.map((): ResourceMatch["schedules"] => []);
  let entriesLeft = MAX_INHERITED_ENTRIES;
  // The 2 is the list's own brackets.
  let bytesLeft = MAX_INHERITED_BYTES - 2;
  let charsLeft = room - 2;
  const longest = inherited.reduce((n, entries) => Math.max(n, entries.length), 0);
  // Monitors in the same workflow share entry objects, so each one is measured only once.
  const sizes = new Map<ResourceMatch["schedules"][number], ReturnType<typeof printedBytes>>();
  fill: for (let turn = 0; turn < longest; turn++) {
    for (const [i, entries] of inherited.entries()) {
      if (turn >= entries.length) continue;
      if (!entriesLeft || bytesLeft < MIN_ENTRY_BYTES || charsLeft < MIN_ENTRY_BYTES) break fill;
      let size = sizes.get(entries[turn]);
      if (size === undefined) {
        size = printedBytes(entries[turn]);
        sizes.set(entries[turn], size);
      }
      // Too big for what is left: skip only this one, since later entries may still fit.
      if (size.bytes > bytesLeft || size.chars > charsLeft) continue;
      entriesLeft--;
      bytesLeft -= size.bytes;
      charsLeft -= size.chars;
      kept[i].push(entries[turn]);
    }
  }

  matches.forEach((match, i) => {
    if (!inherited[i].length) return;
    // Re-adding both lists puts any flags first in the JSON, then workflows, then schedules, for when long text is cut off.
    const { schedules: direct, workflows } = match;
    delete (match as Partial<ResourceMatch>).schedules;
    delete match.workflows;
    if (kept[i].length < inherited[i].length) {
      match.inheritedSchedulesTruncated = true;
      match.inheritedSchedulesTotal = inherited[i].length;
    }
    if (workflows !== undefined) match.workflows = workflows;
    match.schedules = [...direct, ...kept[i]];
  });
}
