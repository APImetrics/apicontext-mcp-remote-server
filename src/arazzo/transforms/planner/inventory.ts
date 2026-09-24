import { TransformInputError } from "../errors";

/** Normalized existing resources from the inventory list operations. */

export interface Header {
  key: string;
  value: string;
}

export interface ExistingMonitor {
  id: string;
  kind: "http" | "browser" | "other";
  name: string;
  url?: string;
  method?: string;
  tags: string[];
  headers: Header[];
  projectId?: string;
  lastUpdate?: string;
}

export interface ExistingWorkflow {
  id: string;
  name: string;
  callIds: string[];
  stopOnFailure?: boolean;
  tags: string[];
  lastUpdate?: string;
}

export interface ExistingSchedule {
  id: string;
  name: string;
  frequency?: number;
  targetIds: string[];
  regions: string[];
  locations: string[];
  tags: string[];
  lastUpdate?: string;
}

type Obj = Record<string, any>;

/** list-monitors items: { id, meta:{monitor_type,name,tags,project_id}, request?:{url,method,headers}, setup?:{url} } */
export function normalizeMonitors(raw: unknown): ExistingMonitor[] {
  return asArray(raw, "monitors").map((m: Obj) => {
    const type = String(m?.meta?.monitor_type ?? "api");
    return {
      id: String(m?.id ?? ""),
      kind: type === "api" ? "http" : type === "www" ? "browser" : "other",
      name: String(m?.meta?.name ?? ""),
      url: str(m?.request?.url ?? m?.setup?.url),
      method: str(m?.request?.method)?.toUpperCase(),
      tags: strings(m?.meta?.tags),
      headers: headers(m?.request?.headers),
      projectId: str(m?.meta?.project_id),
      lastUpdate: str(m?.meta?.last_update),
    };
  });
}

/** list-workflows items: { id, meta:{name,tags,last_update}, workflow:{call_ids,stop_on_failure} } */
export function normalizeWorkflows(raw: unknown): ExistingWorkflow[] {
  return asArray(raw, "workflows").map((w: Obj) => ({
    id: String(w?.id ?? ""),
    name: String(w?.meta?.name ?? ""),
    callIds: strings(w?.workflow?.call_ids),
    stopOnFailure: typeof w?.workflow?.stop_on_failure === "boolean" ? w.workflow.stop_on_failure : undefined,
    tags: strings(w?.meta?.tags),
    lastUpdate: str(w?.meta?.last_update),
  }));
}

/** /api/3 list-schedules items: { meta:{id,name,tags,last_update}, schedule:{frequency,target_ids,regions,locations} } */
export function normalizeSchedules(raw: unknown): ExistingSchedule[] {
  return asArray(raw, "schedules").map((s: Obj) => ({
    id: String(s?.meta?.id ?? s?.id ?? ""),
    name: String(s?.meta?.name ?? ""),
    frequency: typeof s?.schedule?.frequency === "number" ? s.schedule.frequency : undefined,
    targetIds: strings(s?.schedule?.target_ids),
    regions: strings(s?.schedule?.regions),
    locations: strings(s?.schedule?.locations),
    tags: strings(s?.meta?.tags),
    lastUpdate: str(s?.meta?.last_update),
  }));
}

/** Lower-case scheme and host, drop a trailing slash on the path and any fragment. */
export function normalizeUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const u = new URL(url.trim());
    const path = u.pathname.length > 1 ? u.pathname.replace(/\/+$/, "") : "";
    return `${u.protocol}//${u.host.toLowerCase()}${path}${u.search}`;
  } catch {
    return url.trim();
  }
}

function asArray(raw: unknown, name: string): Obj[] {
  if (!Array.isArray(raw)) throw new TransformInputError(`planMonitoringConfiguration: \`${name}\` must be an array`);
  return raw as Obj[];
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v ? v : undefined;
}

function strings(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
}

function headers(v: unknown): Header[] {
  if (Array.isArray(v)) {
    return v.filter((h) => h && typeof h.key === "string").map((h) => ({ key: h.key, value: String(h.value ?? "") }));
  }
  if (v && typeof v === "object") return Object.entries(v).map(([key, value]) => ({ key, value: String(value) }));
  return [];
}
