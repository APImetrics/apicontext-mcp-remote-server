import { redactPath } from "../redaction";
import { TransformInputError } from "./errors";

/**
 * An http(s) URL with userinfo, query and fragment removed and credential-looking path segments replaced; anything else
 * is dropped. Query strings often carry keys, and webhook URLs carry them in the path.
 */
export function publicUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    parsed.username = ""; parsed.password = ""; parsed.search = ""; parsed.hash = "";
    parsed.pathname = redactPath(parsed.pathname, parsed.hostname);
    return parsed.toString();
  } catch {
    return undefined;
  }
}

/** The agent list without agent network addresses (remote_addr), at any depth. */
export function publicAgents({ agents }: Record<string, unknown>): unknown {
  const strip = (v: unknown): unknown => Array.isArray(v)
    ? v.map(strip)
    : v && typeof v === "object"
      ? Object.fromEntries(Object.entries(v).filter(([k]) => k !== "remote_addr").map(([k, x]) => [k, strip(x)]))
      : v;
  return strip(agents);
}

/** Project only the monitor fields needed for discovery; never return request credentials. */
export function publicMonitorInventory({ monitors }: Record<string, unknown>) {
  if (!Array.isArray(monitors)) throw new TransformInputError("publicMonitorInventory: monitors must be an array");
  return monitors.map((monitor: any) => {
    const meta = monitor?.meta ?? {};
    const request = monitor?.request ?? {};
    const url = publicUrl(request.url ?? monitor?.setup?.url);
    return {
      id: typeof monitor?.id === "string" ? monitor.id : "",
      meta: {
        ...(typeof meta.name === "string" ? { name: meta.name } : {}),
        ...(typeof meta.monitor_type === "string" ? { monitor_type: meta.monitor_type } : {}),
      },
      ...(url || typeof request.method === "string" ? { request: {
        ...(url ? { url } : {}),
        ...(typeof request.method === "string" ? { method: request.method } : {}),
      } } : {}),
    };
  });
}

/** A single monitor's identity only; request configuration may contain credentials. */
export function publicMonitorIdentity({ monitor }: Record<string, unknown>) {
  if (!monitor || typeof monitor !== "object" || Array.isArray(monitor)) throw new TransformInputError("publicMonitorIdentity: monitor must be an object");
  const m = monitor as Record<string, any>;
  const name = typeof m.name === "string" ? m.name : m.meta?.name;
  return {
    ...(typeof m.id === "string" ? { id: m.id } : {}),
    ...(typeof name === "string" ? { name } : {}),
    ...(typeof m.meta?.monitor_type === "string" ? { monitorType: m.meta.monitor_type } : {}),
  };
}
