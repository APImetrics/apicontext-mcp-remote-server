import { describe, expect, it } from "vitest";
import { applyPlan } from "../src/apply/executor";
import { executeWorkflow } from "../src/arazzo/executor";
import type { ExecutionContext, Manifest, ManifestWorkflow, OperationInvoker, OperationRequest, WorkflowEnvelope } from "../src/arazzo/types";
import type { ConfigurationPlan } from "../src/arazzo/transforms/planner/types";
import manifestJson from "../src/generated/manifest.json";

const manifest = manifestJson as unknown as Manifest;
const planWorkflow = manifest.workflows.find((w) => w.workflowId === "brand_market_monitoring_setup") as ManifestWorkflow;

/**
 * A stateful fake of the APIContext API: inventory lists reflect what has been
 * created, reads return stored resources, and every request is recorded.
 */
class FakeApi implements OperationInvoker {
  calls: OperationRequest[] = [];
  monitors = new Map<string, any>();
  workflows = new Map<string, any>();
  schedules = new Map<string, any>();
  failOn: { operationId: string; status: number } | null = null;
  tamper: ((operationId: string, body: any) => any) | null = null;
  private seq = 0;

  private id(prefix: string) {
    return `${prefix}-${++this.seq}`;
  }
  private meta = () => ({ project_id: "p1", next_cursor: null, more: false });
  private param = (path: string) => decodeURIComponent(path.split("/").filter(Boolean).pop()!);

  async invoke(req: OperationRequest) {
    this.calls.push(req);
    if (this.failOn && this.failOn.operationId === req.operationId) return { status: this.failOn.status, body: { message: "boom", token: "x" } };
    const body = req.body as any;
    const respond = (status: number, b: any) => ({ status, body: this.tamper ? this.tamper(req.operationId, b) : b });
    switch (req.operationId) {
      case "list-monitors":
        return respond(200, { data: [...this.monitors.values()], meta: this.meta() });
      case "list-workflows":
        return respond(200, { results: [...this.workflows.values()], meta: this.meta() });
      case "list-schedules":
        return respond(200, { data: [...this.schedules.values()], meta: this.meta() });
      case "list-agents-for-project":
        return respond(200, {
          agents: {
            "fr-api": { agent: { country: "FR" }, agent_type: "api" },
            "fr-www": { agent: { country: "FR" }, agent_type: "www" },
          },
          regions: [],
        });
      case "create-call": {
        const id = this.id("call");
        const m = { id, meta: { monitor_type: "api", name: body.meta.name, tags: body.meta.tags, project_id: "p1" }, request: { ...body.request } };
        this.monitors.set(id, m);
        return respond(200, m);
      }
      case "update-call": {
        const m = this.monitors.get(this.param(req.path));
        m.meta = { ...m.meta, ...body.meta };
        m.request = { ...m.request, ...body.request };
        return respond(200, m);
      }
      case "get-call":
        return this.monitors.has(this.param(req.path)) ? respond(200, this.monitors.get(this.param(req.path))) : respond(404, {});
      case "delete-call":
        return this.monitors.delete(this.param(req.path)) ? respond(200, {}) : respond(404, {});
      case "create-browser-monitor": {
        const id = this.id("www");
        const m = { id, meta: { monitor_type: "www", name: body.name, tags: body.tags, project_id: "p1" }, setup: { url: body.url } };
        this.monitors.set(id, m);
        return respond(200, m);
      }
      case "read-browser-monitor":
        return this.monitors.has(this.param(req.path)) ? respond(200, this.monitors.get(this.param(req.path))) : respond(404, {});
      case "delete-browser-monitor":
        return this.monitors.delete(this.param(req.path)) ? respond(200, {}) : respond(404, {});
      case "create-workflow": {
        const id = this.id("wf");
        const w = { id, meta: { name: body.meta.name, tags: body.meta.tags ?? [] }, workflow: { ...body.workflow } };
        this.workflows.set(id, w);
        return respond(200, w);
      }
      case "get-workflow":
        return this.workflows.has(this.param(req.path)) ? respond(200, this.workflows.get(this.param(req.path))) : respond(404, {});
      case "delete-workflow":
        return this.workflows.delete(this.param(req.path)) ? respond(200, {}) : respond(404, {});
      case "create-schedule": {
        const id = this.id("sch");
        const s = {
          meta: { id, name: body.name, tags: body.tags ?? [] },
          schedule: { frequency: body.frequency, target_ids: body.targets, regions: body.regions, locations: body.locations },
        };
        this.schedules.set(id, s);
        return respond(200, s);
      }
      case "get-schedule":
        return this.schedules.has(this.param(req.path)) ? respond(200, this.schedules.get(this.param(req.path))) : respond(404, {});
      case "delete-schedule":
        return this.schedules.delete(this.param(req.path)) ? respond(200, {}) : respond(404, {});
      default:
        return respond(404, { message: `unexpected ${req.operationId}` });
    }
  }

  mutations() {
    return this.calls.filter((c) => c.method !== "GET").map((c) => c.operationId);
  }
}

const DESIRED = {
  brand: "Example",
  markets: [
    { key: "fr_fr", name: "France", region: "Country:FR", journeys: [{ key: "home", label: "Home", url: "https://ex.com/fr" }, { key: "plp", label: "Listing", url: "https://ex.com/fr/p" }] },
  ],
};

const ctx = (): ExecutionContext => ({ executionId: "apply-1", projectId: "p1", now: () => new Date("2026-09-25T10:00:00Z"), logger: { log: () => {} } });

async function planHash(api: FakeApi, desired = DESIRED): Promise<string> {
  const env = await executeWorkflow(planWorkflow, manifest.specVersion, desired, api, ctx());
  return (env.data.configurationPlan as ConfigurationPlan).planHash;
}

function apply(api: FakeApi, hash: string, over: Partial<Parameters<typeof applyPlan>[1]> = {}, desired = DESIRED): Promise<WorkflowEnvelope> {
  return applyPlan(desired, { planHash: hash, mode: "apply", rollbackOnFailure: true, applyUpdates: false, ...over }, api, ctx(), {
    planWorkflow,
    specVersion: manifest.specVersion,
  });
}

describe("applyPlan", () => {
  it("applies a fresh plan in dependency order, resolving references, and verifies by read-back", async () => {
    const api = new FakeApi();
    const hash = await planHash(api);
    const env = await apply(api, hash);
    const data = env.data as any;

    expect(env.status, JSON.stringify(env.error)).toBe("ok");
    expect(api.mutations()).toEqual([
      "create-call", "create-browser-monitor", "create-call", "create-browser-monitor",
      "create-workflow",
      "create-schedule", "create-schedule", "create-schedule",
    ]);
    expect(api.mutations()).not.toContain("delete-call");

    // References resolved to the real ids returned by earlier creates.
    const wf = [...api.workflows.values()][0];
    expect(wf.workflow.call_ids).toEqual([api.monitors.get("call-1").id, api.monitors.get("call-3").id]);
    const httpSchedule = [...api.schedules.values()].find((s) => s.meta.name.endsWith("HTTP schedule"))!;
    expect(httpSchedule.schedule.target_ids).toEqual(["call-1", "call-3"]);
    expect(httpSchedule.schedule.regions).toEqual(["Country:FR"]);

    // Verification read every created resource.
    expect(data.verification).toHaveLength(8);
    expect(data.verification.every((v: any) => v.ok)).toBe(true);
    expect(Object.keys(data.created)).toHaveLength(8);
    expect(data.journal.filter((j: any) => j.kind === "verify")).toHaveLength(8);
    expect(env.lineage.operations.filter((o) => o.mutation)).toHaveLength(8);
    expect(env.summary).toMatch(/8 created, 0 updated, 0 reused; all 8 verified/);
  });

  it("is idempotent: re-planning after apply yields reuse and a no-op apply", async () => {
    const api = new FakeApi();
    await apply(api, await planHash(api));
    const before = api.mutations().length;
    const env = await apply(api, await planHash(api));
    expect(env.status).toBe("ok");
    expect((env.data as any).alreadyApplied).toBe(true);
    expect(api.mutations()).toHaveLength(before);
    const ids = Object.fromEntries((env.data as any).skipped.map((s: any) => [s.actionId, s.resourceId]));
    expect(ids).toEqual({
      reuse_http_fr_fr_home: "call-1",
      reuse_browser_fr_fr_home: "www-2",
      reuse_http_fr_fr_plp: "call-3",
      reuse_browser_fr_fr_plp: "www-4",
      reuse_workflow_fr_fr: "wf-5",
      reuse_schedule_http_fr_fr_http: "sch-6",
      reuse_schedule_browser_fr_fr_browser: "sch-7",
      reuse_schedule_workflow_fr_fr_workflow: "sch-8",
    });
  });

  it("says nothing needs changing when an applied plan is re-run with its old hash, without mutating", async () => {
    const api = new FakeApi();
    const hash = await planHash(api);
    expect((await apply(api, hash)).status).toBe("ok");
    const before = api.mutations().length;
    const env = await apply(api, hash);
    expect(env.status).toBe("error");
    expect(env.error).toMatchObject({
      code: "PLAN_HASH_MISMATCH",
      message: "Nothing to change: the desired state is already applied. Re-plan to get the current hash.",
    });
    expect(api.mutations()).toHaveLength(before);
  });

  it("refuses when the planHash no longer matches, without mutating", async () => {
    const api = new FakeApi();
    const hash = await planHash(api);
    api.monitors.set("stray", { id: "stray", meta: { monitor_type: "api", name: "unrelated", tags: [], last_update: "x" }, request: { url: "https://o.example" } });
    const env = await apply(api, hash);
    expect(env.status).toBe("error");
    expect(env.error?.code).toBe("PLAN_HASH_MISMATCH");
    expect(env.error?.message).toMatch(/^The live plan hash is .+ The inventory or desired state changed since the plan was reviewed; run brand_market_monitoring_setup again and review the new plan\.$/);
    expect(api.mutations()).toEqual([]);
  });

  it("keeps the changed-plan message when a stale hash meets a blocked plan or a pending update", async () => {
    const changed = { code: "PLAN_HASH_MISMATCH", message: expect.stringMatching(/^The live plan hash is /) };
    const api = new FakeApi();
    const hash = await planHash(api);
    await apply(api, hash);
    const before = api.mutations().length;

    // A second monitor with the same name is a conflict: nothing to create or update, but not applied either.
    api.monitors.set("twin", { ...api.monitors.get("call-1"), id: "twin" });
    const blocked = await apply(api, hash);
    expect(blocked.data.planStatus).toBe("blocked");
    expect(blocked.error).toMatchObject(changed);
    api.monitors.delete("twin");

    api.monitors.get("call-1").meta.tags = [];
    const drifted = await apply(api, hash);
    expect(drifted.error).toMatchObject(changed);
    expect(api.mutations()).toHaveLength(before);
  });

  it("refuses a blocked plan", async () => {
    const api = new FakeApi();
    const desired = { ...DESIRED, markets: [{ ...DESIRED.markets[0], region: "Country:JP" }] };
    const env = await apply(api, await planHash(api, desired), {}, desired);
    expect(env.error?.code).toBe("PLAN_BLOCKED");
    expect(api.mutations()).toEqual([]);
  });

  it("requires opt-in for updates, then applies and verifies them", async () => {
    const api = new FakeApi();
    api.monitors.set("old", {
      id: "old",
      meta: { monitor_type: "api", name: "[fr_fr] Example — Home (HTTP)", tags: ["standard_headers"], project_id: "p1" },
      request: { url: "https://ex.com/fr", method: "GET", headers: [] },
    });
    const refused = await apply(api, await planHash(api));
    expect(refused.error?.code).toBe("UPDATES_REQUIRE_OPT_IN");
    expect(api.mutations()).toEqual([]);

    const env = await apply(api, await planHash(api), { applyUpdates: true });
    expect(env.status, JSON.stringify(env.error)).toBe("ok");
    expect(api.mutations()).toContain("update-call");
    expect(api.monitors.get("old").meta.tags).toEqual(["standard_headers", "timeout:60", "full_dns"]);
    expect(env.summary).toMatch(/7 created, 1 updated/);
  });

  it("dry_run lists the execution order and makes no requests beyond planning", async () => {
    const api = new FakeApi();
    const hash = await planHash(api);
    const env = await apply(api, hash, { mode: "dry_run" });
    expect(env.status).toBe("ok");
    expect((env.data as any).executionOrder.map((a: any) => a.actionId)).toEqual([
      "create_http_fr_fr_home", "create_browser_fr_fr_home", "create_http_fr_fr_plp", "create_browser_fr_fr_plp",
      "create_workflow_fr_fr",
      "create_schedule_http_fr_fr_http", "create_schedule_browser_fr_fr_browser", "create_schedule_workflow_fr_fr_workflow",
    ]);
    expect(api.mutations()).toEqual([]);
  });

  it("compensates its own creates when a later action fails", async () => {
    const api = new FakeApi();
    const hash = await planHash(api);
    api.failOn = { operationId: "create-workflow", status: 500 };
    const env = await apply(api, hash);
    const data = env.data as any;

    expect(env.status).toBe("error");
    expect(env.error).toMatchObject({ code: "ACTION_FAILED", httpStatus: 500 });
    expect(env.error?.detail).toContain("[redacted]");
    expect(env.error?.detail).not.toContain('"x"');
    expect(data.compensation).toMatchObject({ attempted: true, complete: true });
    expect(data.compensation.entries.map((e: any) => e.operationId)).toEqual([
      "delete-browser-monitor", "delete-call", "delete-browser-monitor", "delete-call",
    ]);
    expect(api.monitors.size).toBe(0);
    expect(env.summary).toMatch(/all were compensated/);
  });

  it("never sends a request whose path a returned id of .. would change, including its compensating deletes", async () => {
    const api = new FakeApi();
    const hash = await planHash(api);
    api.tamper = (operationId, body) => (operationId === "create-call" ? { ...body, id: ".." } : body);
    const env = await apply(api, hash);

    // Partial: the two monitors whose id came back as ".." cannot be deleted, so resources remain.
    expect(env.status).toBe("partial");
    expect(api.calls.filter((c) => c.path.split("/").some((seg) => seg === ".." || seg === "."))).toEqual([]);
    expect(env.error).toMatchObject({ code: "ACTION_FAILED" });
    expect(env.error?.message).toMatch(/cannot be "\.\."/);
    // The rest were still rolled back; the two monitors whose id was ".." could not be, and the result says so.
    const compensation = (env.data as any).compensation;
    expect(compensation.attempted).toBe(true);
    expect(compensation.complete).toBe(false);
    expect(compensation.entries.filter((e: any) => e.operationId === "delete-schedule" && e.ok)).toHaveLength(3);
    const refused = compensation.entries.filter((e: any) => !e.ok);
    expect(refused.map((e: any) => [e.operationId, e.status])).toEqual([["delete-call", 0], ["delete-call", 0]]);
    expect(refused[0].detail).toMatch(/cannot be "\.\."/);
    expect(env.summary).toMatch(/compensation was incomplete/);
  });

  it("reports partial when compensation is disabled", async () => {
    const api = new FakeApi();
    const hash = await planHash(api);
    api.failOn = { operationId: "create-schedule", status: 503 };
    const env = await apply(api, hash, { rollbackOnFailure: false });
    expect(env.status).toBe("partial");
    expect(api.monitors.size).toBe(4);
    expect((env.data as any).compensation.attempted).toBe(false);
  });

  it("fails verification when a read-back differs, and compensates", async () => {
    const api = new FakeApi();
    const hash = await planHash(api);
    api.tamper = (op, body) => (op === "get-schedule" ? { ...body, schedule: { ...body.schedule, frequency: 999 } } : body);
    const env = await apply(api, hash);
    expect(env.error?.code).toBe("VERIFICATION_FAILED");
    const failed = (env.data as any).verification.filter((v: any) => !v.ok);
    expect(failed.length).toBe(3);
    expect(failed[0].mismatches[0]).toMatchObject({ pointer: "/schedule/frequency", actual: 999 });
    expect((env.data as any).compensation.complete).toBe(true);
    expect(api.schedules.size + api.workflows.size + api.monitors.size).toBe(0);
  });

  it("never issues a delete for a resource it did not create", async () => {
    const api = new FakeApi();
    api.monitors.set("keep", { id: "keep", meta: { monitor_type: "api", name: "keep me", tags: [], project_id: "p1" }, request: { url: "https://keep.example" } });
    api.failOn = { operationId: "create-schedule", status: 500 };
    await apply(api, await planHash(api));
    const deleted = api.calls.filter((c) => c.operationId.startsWith("delete")).map((c) => c.path);
    expect(deleted.some((p) => p.includes("keep"))).toBe(false);
    expect(api.monitors.has("keep")).toBe(true);
  });
});
