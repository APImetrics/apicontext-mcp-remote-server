import { TransformInputError } from "./errors";

/**
 * Normalized view of `list-agents-for-project`, which returns
 *   { agents: { <locationId>: { agent: { country, continent, … }, agent_type?, meta? } },
 *     regions: [ { id, locations: [locationId…] } ] }
 * (shape per APIm-Frontend src/js/schedule-validation.js). Agent type defaults
 * to "api"; "www" agents run browser monitors.
 */
export interface AgentLocation {
  id: string;
  type: string;
  country?: string;
  continent?: string;
}

export interface AgentInventory {
  locations: Map<string, AgentLocation>;
  /** Lower-cased region id (with and without a "continent:" prefix) → location ids. */
  regions: Map<string, string[]>;
}

type Obj = Record<string, any>;

export function normalizeAgents(raw: unknown): AgentInventory {
  if (!raw || typeof raw !== "object") throw new TransformInputError("agents must be the list-agents-for-project response");
  const body = raw as Obj;
  const locations = new Map<string, AgentLocation>();
  const entries: [string, Obj][] = Array.isArray(body.agents)
    ? body.agents.map((a: Obj) => [String(a.id ?? a.location_id ?? ""), a])
    : Object.entries(body.agents ?? {});
  for (const [id, a] of entries) {
    if (!id) continue;
    const info: Obj = a?.agent ?? a ?? {};
    locations.set(id, {
      id,
      type: String(a?.agent_type ?? a?.meta?.agent_type ?? info.agent_type ?? "api"),
      country: upper(info.country ?? a?.country),
      continent: upper(info.continent ?? a?.continent),
    });
  }
  const regions = new Map<string, string[]>();
  for (const r of Array.isArray(body.regions) ? body.regions : []) {
    if (!r?.id || !Array.isArray(r.locations)) continue;
    const key = String(r.id).toLowerCase();
    regions.set(key, r.locations.map(String));
    regions.set(key.replace(/^continent:/, ""), r.locations.map(String));
  }
  return { locations, regions };
}

/**
 * Location ids that a schedule targeting `region` would use for monitors of
 * `type`. Supports "all", "Country:XX" and "Continent:XX". Never falls back.
 */
export function locationsForRegion(inv: AgentInventory, region: string, type: string): string[] {
  const ofType = (ids: Iterable<string>) =>
    [...ids].filter((id) => inv.locations.get(id)?.type === type).sort();

  if (region === "all") return ofType(inv.regions.get("all") ?? inv.locations.keys());
  const country = region.match(/^Country:([A-Z]{2})$/);
  if (country) return ofType([...inv.locations.values()].filter((l) => l.country === country[1]).map((l) => l.id));
  const continent = region.match(/^Continent:([A-Z]{2})$/);
  if (continent) {
    const listed = inv.regions.get(continent[1].toLowerCase());
    if (listed) return ofType(listed);
    return ofType([...inv.locations.values()].filter((l) => l.continent === continent[1]).map((l) => l.id));
  }
  return [];
}

function upper(v: unknown): string | undefined {
  return typeof v === "string" && v ? v.toUpperCase() : undefined;
}
