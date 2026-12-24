/** A bounded assessment of already-collected evidence. It does not perform checks. */
export interface HostObservation {
  id: string;
  hostname: string;
  check: string;
  location: string;
  state: "pass" | "fail" | "slow" | "unknown";
  observedAt: string;
}
export interface ExpectedCheck { check: string; location: string }
export function assessHostObservations(observations: HostObservation[], expected: ExpectedCheck[], window?: { from: string; to: string }, scope?: { hostname: string; complete: boolean }) {
  const start = window ? Date.parse(window.from) : NaN;
  const end = window ? Date.parse(window.to) : NaN;
  const windowValid = Number.isFinite(start) && Number.isFinite(end) && start < end;
  const hostname = scope?.hostname?.trim().toLowerCase();
  const hostnameValid = Boolean(hostname && /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(hostname) && !hostname.includes(".."));
  const eligible = observations.filter((o) => o && hostnameValid && typeof o.hostname === "string" && o.hostname.toLowerCase() === hostname && typeof o.id === "string" && o.id.trim() &&
    typeof o.check === "string" && o.check.trim() && typeof o.location === "string" && o.location.trim() &&
    typeof o.observedAt === "string" && !Number.isNaN(Date.parse(o.observedAt)) &&
    windowValid && Date.parse(o.observedAt) >= start && Date.parse(o.observedAt) < end &&
    ["pass", "fail", "slow", "unknown"].includes(o.state));
  const ids = new Set<string>();
  const duplicates = new Set<string>();
  eligible.forEach((o) => { if (ids.has(o.id)) duplicates.add(o.id); ids.add(o.id); });
  const valid = eligible.filter((o) => !duplicates.has(o.id));
  const pair = (check: string, location: string) => JSON.stringify([check, location]);
  const seen = new Set(valid.map((o) => pair(o.check, o.location)));
  const missing = expected.filter((e) => !seen.has(pair(e.check, e.location)));
  const incomplete = !hostnameValid || scope?.complete !== true || !windowValid || !expected.length || missing.length > 0 || valid.length !== observations.length ||
    valid.some((o) => o.state === "unknown") || duplicates.size > 0;
  const issues = valid.filter((o) => o.state === "fail" || o.state === "slow");
  const status = issues.length ? "issues_observed" : incomplete || !valid.length ? "insufficient_evidence" : "no_issues_observed";
  return { status, observations: valid, missing, incomplete, issues,
    scope: "Completed observations only. A single check does not establish overall health or a trend." };
}
