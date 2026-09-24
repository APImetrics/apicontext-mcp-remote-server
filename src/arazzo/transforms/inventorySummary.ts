import { normalizeAgents } from "./agents";
import { TransformInputError } from "./errors";

/** Counts of project resources. Tolerates missing fields; empty arrays are fine. */
export function inventorySummary(args: Record<string, unknown>) {
  const { monitors, workflows, schedules, agents } = args;
  for (const [name, v] of Object.entries({ monitors, workflows, schedules })) {
    if (!Array.isArray(v)) throw new TransformInputError(`inventorySummary: \`${name}\` must be an array`);
  }
  const inv = normalizeAgents(agents);

  const monitorsByType: Record<string, number> = {};
  for (const m of monitors as Record<string, any>[]) {
    const t = String(m?.meta?.monitor_type ?? "api");
    monitorsByType[t] = (monitorsByType[t] ?? 0) + 1;
  }
  const agentsByType: Record<string, number> = {};
  const agentsByCountry: Record<string, number> = {};
  for (const a of inv.locations.values()) {
    agentsByType[a.type] = (agentsByType[a.type] ?? 0) + 1;
    const c = a.country ?? "unknown";
    agentsByCountry[c] = (agentsByCountry[c] ?? 0) + 1;
  }

  return {
    monitors: { total: (monitors as unknown[]).length, byType: sortKeys(monitorsByType) },
    workflows: { total: (workflows as unknown[]).length },
    schedules: { total: (schedules as unknown[]).length },
    agents: { total: inv.locations.size, byType: sortKeys(agentsByType), byCountry: sortKeys(agentsByCountry) },
  };
}

function sortKeys(o: Record<string, number>): Record<string, number> {
  return Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b)));
}
