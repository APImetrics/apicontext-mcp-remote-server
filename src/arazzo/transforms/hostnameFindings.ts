import { TransformInputError } from "./errors";

type Item = { id?: unknown; meta?: { domain?: unknown; url?: unknown; call_id?: unknown; location_id?: unknown; start_time?: unknown; result_category?: unknown; result?: unknown; http_code?: unknown } };
/** Existing results only. A lack of matching failures never establishes overall health. */
export function hostnameFindings(args: Record<string, unknown>, includePasses = false) {
  const { hostname, failures, warnings, slow, passes, window } = args;
  if (typeof hostname !== "string" || !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(hostname) || hostname.includes("..")) throw new TransformInputError("hostnameFindings: expected a hostname");
  if (!Array.isArray(failures) || !Array.isArray(warnings) || !Array.isArray(slow) || (includePasses && !Array.isArray(passes)) || !window || typeof window !== "object") throw new TransformInputError("hostnameFindings: missing evidence or window");
  const w = window as { from?: string; to?: string };
  const from = Date.parse(w.from ?? ""), to = Date.parse(w.to ?? "");
  if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to) throw new TransformInputError("hostnameFindings: invalid window");
  const target = hostname.toLowerCase();
  const candidates = [...failures.map((item) => ({item, kind: "FAIL"})), ...warnings.map((item) => ({item, kind: "WARNING"})), ...slow.map((item) => ({item, kind: "SLOW"}))] as {item: Item; kind: string}[];
  if (includePasses && Array.isArray(passes)) {
    for (const item of passes) candidates.push({ item, kind: "PASS" });
  }
  const byId = new Map<string, Item[]>();
  let excluded = 0;
  for (const {item, kind} of candidates) {
    if (!item || typeof item !== "object" || !item.meta) { excluded++; continue; }
    const m = item.meta;
    let urlHost: string | null = null;
    if (typeof m.url === "string") { try { urlHost = new URL(m.url).hostname.toLowerCase(); } catch { excluded++; continue; } }
    const domain = typeof m.domain === "string" ? m.domain.toLowerCase() : null;
    if (urlHost && domain && urlHost !== domain) { excluded++; continue; }
    const actual = urlHost || domain;
    if (!actual) { excluded++; continue; }
    if (actual !== target) continue;
    const timestamp = typeof m.start_time === "string" ? Date.parse(m.start_time) : NaN;
    if (typeof item.id !== "string" || !item.id.trim() || !Number.isFinite(timestamp) || timestamp < from || timestamp >= to || m.result_category !== kind) { excluded++; continue; }
    byId.set(item.id, [...(byId.get(item.id) || []), item]);
  }
  const findings = [...byId.entries()].flatMap(([id, items]) => {
    if (items.length !== 1) { excluded += items.length; return []; }
    const m = items[0].meta!;
    return [{ resultId: id, category: m.result_category, monitorId: typeof m.call_id === "string" ? m.call_id : null, locationId: typeof m.location_id === "string" ? m.location_id : null, observedAt: m.start_time, httpStatus: typeof m.http_code === "number" && Number.isInteger(m.http_code) && m.http_code >= 100 && m.http_code <= 599 ? m.http_code : null }];
  });
  return { hostname: target, window: { from: w.from, to: w.to }, coverage: "incomplete", note: "Existing failures, warnings and slow results only. Passing checks and unmonitored endpoints are not assessed. No findings does not mean the app is healthy.", excluded, findings };
}
