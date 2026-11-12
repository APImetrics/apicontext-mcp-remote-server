/**
 * Does another environment's API have every operation this server calls? (Pure; used by check-spec.ts and tests.)
 *
 * The workflows compile against the pinned QC snapshot, and the server sends each request to the method and path
 * recorded at build time. QC runs ahead of prod, so a workflow written against a QC-only operation compiles and passes
 * the tests, then fails in prod. This compares every route the server can call with the target environment's
 * OpenAPI document.
 */
import type { Manifest } from "../src/arazzo/types";
import { METHODS } from "./compile";

export interface Route {
  operationId: string;
  method: string;
  path: string;
  /** Who calls it, for the error message: a workflow step, the apply executor, a core tool. */
  usedBy: string;
}

/** Every route the server calls: the compiled workflow steps, the apply executor's routes and the core tools'. */
export function requiredRoutes(
  manifest: Manifest,
  applyRoutes: Record<string, { method: string; path: string }>,
  coreRoutes: { operationId: string; method: string; path: string }[],
): Route[] {
  const routes: Route[] = [];
  for (const wf of manifest.workflows) {
    for (const step of wf.steps) {
      routes.push({ operationId: step.operationId, method: step.method, path: step.pathTemplate, usedBy: `${wf.workflowId} › ${step.stepId}` });
    }
  }
  for (const [operationId, r] of Object.entries(applyRoutes)) routes.push({ operationId, ...r, usedBy: "apply_monitoring_plan" });
  for (const r of coreRoutes) routes.push({ ...r, usedBy: "core tools" });
  return routes;
}

/**
 * The request a route sends: method and path with the path parameters' names blanked, since the server fills them in
 * by position in the URL and a parameter renamed in one spec (`{call_id}` / `{id}`) is still the same request.
 */
const routeKey = (method: string, path: string) => `${method.toUpperCase()} ${path.replace(/\{[^}]*\}/g, "{}")}`;

/** One message per route the spec lacks at the same method and path; empty when everything is there. */
export function findIncompatibilities(routes: Route[], spec: { paths?: Record<string, unknown> }): string[] {
  const byId = new Map<string, string[]>();
  const routeKeys = new Set<string>();
  for (const [path, item] of Object.entries<any>(spec.paths ?? {})) {
    for (const m of METHODS) {
      const op = item?.[m];
      if (!op) continue;
      routeKeys.add(routeKey(m, path));
      if (op.operationId) byId.set(op.operationId, [...(byId.get(op.operationId) ?? []), `${m.toUpperCase()} ${path}`]);
    }
  }

  const errors: string[] = [];
  const seen = new Set<string>();
  for (const r of routes) {
    if (routeKeys.has(routeKey(r.method, r.path))) continue;
    const key = `${r.method.toUpperCase()} ${r.path}`;
    const dedupe = `${r.operationId} ${key} ${r.usedBy}`;
    if (seen.has(dedupe)) continue;
    seen.add(dedupe);
    const elsewhere = byId.get(r.operationId);
    errors.push(
      elsewhere
        ? `${r.usedBy}: "${r.operationId}" is ${key} in the pinned snapshot but ${elsewhere.join(", ")} here`
        : `${r.usedBy}: "${r.operationId}" (${key}) is not in this API`,
    );
  }
  return errors;
}
