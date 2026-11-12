import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { compile } from "../scripts/compile";
import { loadCompileInput, ROOT } from "../scripts/compile-input";
import { findIncompatibilities, requiredRoutes, type Route } from "../scripts/spec-compat";
import { ROUTES as APPLY_ROUTES } from "../src/apply/executor";
import { LIST_PROJECTS } from "../src/mcp/coreTools";

const qcSpec = readFileSync(join(ROOT, "sources", "apimetrics.qc.openapi.json"), "utf8");

const spec = (paths: Record<string, Record<string, { operationId?: string }>>) => ({ openapi: "3.1.0", paths });
const route = (operationId: string, method: string, path: string): Route => ({ operationId, method, path, usedBy: "wf › s1" });

describe("findIncompatibilities", () => {
  it("accepts a route present at the same method and path", () => {
    expect(findIncompatibilities([route("get-x", "GET", "/x")], spec({ "/x": { get: { operationId: "get-x" } } }))).toEqual([]);
  });

  it("reports an operation the API does not have", () => {
    expect(findIncompatibilities([route("get-x", "GET", "/x")], spec({ "/y": { get: { operationId: "get-y" } } }))).toEqual([
      'wf › s1: "get-x" (GET /x) is not in this API',
    ]);
  });

  it("reports an operation that moved, naming where it is now", () => {
    expect(findIncompatibilities([route("get-x", "GET", "/x")], spec({ "/x2": { post: { operationId: "get-x" } } }))).toEqual([
      'wf › s1: "get-x" is GET /x in the pinned snapshot but POST /x2 here',
    ]);
  });

  it("treats a renamed path parameter as the same route", () => {
    expect(
      findIncompatibilities([route("get-x", "GET", "/x/{x_id}/")], spec({ "/x/{id}/": { get: { operationId: "get-x" } } })),
    ).toEqual([]);
  });

  it("does not match a different literal segment", () => {
    expect(findIncompatibilities([route("get-x", "GET", "/x/{id}/a")], spec({ "/x/{id}/b": { get: {} } }))).toHaveLength(1);
  });

  it("reports the same missing route once per caller", () => {
    expect(findIncompatibilities([route("get-x", "GET", "/x"), route("get-x", "GET", "/x")], spec({}))).toHaveLength(1);
  });
});

describe("requiredRoutes against the pinned QC snapshot", () => {
  const { manifest } = compile(loadCompileInput());
  const routes = requiredRoutes(manifest, APPLY_ROUTES, [LIST_PROJECTS]);

  it("covers the workflow steps, the apply routes and the core tools", () => {
    expect(routes.some((r) => r.usedBy.includes(" › "))).toBe(true);
    expect(routes.filter((r) => r.usedBy === "apply_monitoring_plan")).toHaveLength(Object.keys(APPLY_ROUTES).length);
    expect(routes).toContainEqual({ ...LIST_PROJECTS, usedBy: "core tools" });
  });

  it("are all in the QC snapshot itself", () => {
    expect(findIncompatibilities(routes, JSON.parse(qcSpec))).toEqual([]);
  });
});
