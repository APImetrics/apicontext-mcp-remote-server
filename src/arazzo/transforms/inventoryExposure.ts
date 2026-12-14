import { TransformInputError } from "./errors";

/** Project only the monitor fields needed for discovery; never return request credentials. */
export function publicMonitorInventory({ monitors }: Record<string, unknown>) {
  if (!Array.isArray(monitors)) throw new TransformInputError("publicMonitorInventory: monitors must be an array");
  return monitors.map((monitor: any) => {
    const meta = monitor?.meta ?? {};
    const request = monitor?.request ?? {};
    let url: string | undefined;
    try {
      const parsed = new URL(request.url ?? monitor?.setup?.url);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        parsed.username = ""; parsed.password = ""; parsed.search = ""; parsed.hash = "";
        url = parsed.toString();
      }
    } catch { /* missing or invalid URL remains absent */ }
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
