import { describe, expect, it } from "vitest";
import { executeWorkflow, pathSegment } from "../src/arazzo/executor";
import { TransportError } from "../src/arazzo/errors";
import { DEFAULT_LIMITS } from "../src/arazzo/limits";
import type {
  ExecutionContext,
  ManifestStep,
  ManifestWorkflow,
  OperationInvoker,
  OperationRequest,
  OperationResponse,
} from "../src/arazzo/types";

// ── Fixture helpers ─────────────────────────────────────────────────────────

function step(partial: Partial<ManifestStep> & Pick<ManifestStep, "stepId">): ManifestStep {
  return {
    operationId: `op-${partial.stepId}`,
    method: "GET",
    pathTemplate: `/${partial.stepId}`,
    parameters: [],
    successCriteria: [],
    onSuccess: [],
    onFailure: [],
    outputs: {},
    ...partial,
  };
}

function workflow(partial: Partial<ManifestWorkflow>): ManifestWorkflow {
  return {
    workflowId: "wf",
    title: "Test workflow",
    description: "Test workflow",
    source: "test.arazzo.yaml",
    workflowVersion: "1.0.0+abc",
    inputs: { type: "object", properties: {} },
    optionalInputs: [],
    derived: {},
    steps: [],
    outputs: {},
    transforms: {},
    lineage: {},
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    projectScoped: true,
    limits: { ...DEFAULT_LIMITS },
    ...partial,
  };
}

function invoker(handler: (req: OperationRequest) => OperationResponse | Promise<OperationResponse>) {
  const calls: OperationRequest[] = [];
  const inv: OperationInvoker = {
    invoke: async (req) => {
      calls.push(req);
      return handler(req);
    },
  };
  return { inv, calls };
}

function context(overrides: Partial<ExecutionContext> = {}) {
  const events: Record<string, unknown>[] = [];
  const ctx: ExecutionContext = {
    executionId: "exec-1",
    projectId: "proj-1",
    now: () => new Date("2026-09-24T12:00:00Z"),
    logger: { log: (e) => events.push(e) },
    ...overrides,
  };
  return { ctx, events };
}

const ok = (body: unknown): OperationResponse => ({ status: 200, body });
const run = (wf: ManifestWorkflow, inputs: Record<string, unknown>, inv: OperationInvoker, ctx: ExecutionContext) =>
  executeWorkflow(wf, "spec+123", inputs, inv, ctx);

// ── Tests ───────────────────────────────────────────────────────────────────

describe("pathSegment", () => {
  it("encodes a path parameter as one segment, refusing the values that would change the path", () => {
    expect(pathSegment("id", "m 1/../x?y#z")).toBe("m%201%2F..%2Fx%3Fy%23z");
    expect(pathSegment("id", "...")).toBe("...");
    expect(pathSegment("id", "%2e%2e")).toBe("%252e%252e");
    for (const bad of ["", ".", ".."]) expect(() => pathSegment("id", bad)).toThrow(/Path parameter "id" cannot be/);
  });
});

describe("executeWorkflow", () => {
  it("refuses a path parameter of .. without making any request", async () => {
    const wf = workflow({
      inputs: { type: "object", required: ["monitorId"], properties: { monitorId: { type: "string" } } },
      steps: [step({ stepId: "getMonitor", pathTemplate: "/monitors/{id}", parameters: [{ name: "id", in: "path", value: "$inputs.monitorId" }] })],
    });
    for (const monitorId of ["..", ".", ""]) {
      const { inv, calls } = invoker(() => ok({}));
      const env = await run(wf, { monitorId }, inv, context().ctx);
      expect(calls).toHaveLength(0);
      expect(env.status).toBe("error");
      expect(env.error).toMatchObject({ code: "INVALID_INPUT" });
    }
  });

  it("names a refused input the caller's whatever the expression's spelling", async () => {
    for (const value of ["{$inputs.monitorId}", " $inputs.monitorId ", "$inputs.monitorId#"]) {
      const wf = workflow({
        inputs: { type: "object", required: ["monitorId"], properties: { monitorId: { type: "string" } } },
        steps: [step({ stepId: "getMonitor", pathTemplate: "/monitors/{id}", parameters: [{ name: "id", in: "path", value }] })],
      });
      const { inv, calls } = invoker(() => ok({}));
      const env = await run(wf, { monitorId: ".." }, inv, context().ctx);
      expect(calls, value).toHaveLength(0);
      expect(env.error, value).toMatchObject({ code: "INVALID_INPUT" });
    }
  });

  it("calls a refused path parameter from an API response an upstream error, not the caller's input", async () => {
    const wf = workflow({
      steps: [
        step({ stepId: "run", method: "POST", outputs: { resultId: "$response.body#/id" } }),
        step({ stepId: "getResult", pathTemplate: "/results/{key}", parameters: [{ name: "key", in: "path", value: "$steps.run.outputs.resultId" }] }),
      ],
    });
    const { inv, calls } = invoker(() => ok({ id: ".." }));
    const env = await run(wf, {}, inv, context().ctx);
    expect(calls.map((c) => c.path)).toEqual(["/run"]);
    expect(env.error).toMatchObject({ code: "UPSTREAM_ERROR" });
  });


  it("chains steps and returns a complete envelope", async () => {
    const wf = workflow({
      inputs: { type: "object", required: ["monitorId"], properties: { monitorId: { type: "string" } } },
      steps: [
        step({
          stepId: "getMonitor",
          pathTemplate: "/monitors/{id}",
          parameters: [{ name: "id", in: "path", value: "$inputs.monitorId" }],
          successCriteria: [{ condition: "$statusCode == 200" }],
          outputs: { callId: "$response.body#/call_id" },
        }),
        step({
          stepId: "getStats",
          method: "POST",
          pathTemplate: "/calls/{callId}/stats",
          parameters: [{ name: "callId", in: "path", value: "$steps.getMonitor.outputs.callId" }],
          requestBody: { payload: { monitor: "$inputs.monitorId", note: "for {$inputs.monitorId}" } },
          outputs: { rows: "$response.body#/results" },
        }),
      ],
      outputs: { rows: "$steps.getStats.outputs.rows" },
      transforms: { rowCount: { name: "count", args: { items: "$steps.getStats.outputs.rows" } } },
      lineage: { monitorId: "$inputs.monitorId", callId: "$steps.getMonitor.outputs.callId" },
      summaryTemplate: "Monitor {$inputs.monitorId} has stats",
    });
    const { inv, calls } = invoker((req) =>
      req.path === "/monitors/m%201" ? ok({ call_id: "c9" }) : ok({ results: [{ p50: 10 }, { p50: 12 }] }),
    );
    const { ctx, events } = context();

    const env = await run(wf, { monitorId: "m 1" }, inv, ctx);

    expect(calls.map((c) => c.path)).toEqual(["/monitors/m%201", "/calls/c9/stats"]);
    expect(calls[1].body).toEqual({ monitor: "m 1", note: "for m 1" });
    expect(calls.every((c) => c.projectId === "proj-1")).toBe(true);
    expect(env.status).toBe("ok");
    expect(env.data).toEqual({ rows: [{ p50: 10 }, { p50: 12 }], rowCount: 2 });
    expect(env.summary).toBe("Monitor m 1 has stats");
    expect(env.lineage).toMatchObject({
      projectId: "proj-1",
      workflowId: "wf",
      workflowVersion: "1.0.0+abc",
      specVersion: "spec+123",
      executedAt: "2026-09-24T12:00:00.000Z",
      executionId: "exec-1",
      sourceIds: { monitorId: "m 1", callId: "c9" },
    });
    expect(env.lineage.operations).toEqual([
      { stepId: "getMonitor", operationId: "op-getMonitor", status: 200, attempt: 1 },
      { stepId: "getStats", operationId: "op-getStats", status: 200, attempt: 1 },
    ]);
    expect(env.quality).toEqual({ completeness: 1, stepsSucceeded: 2, stepsAttempted: 2, retries: 0 });
    expect(Object.keys(env).sort()).toEqual(
      ["artifacts", "data", "execution", "lineage", "quality", "status", "summary", "warnings"].sort(),
    );
    // Structured logs: one line per step, correlated, no credentials or bodies.
    const stepEvents = events.filter((e) => e.event === "step.end");
    expect(stepEvents).toHaveLength(2);
    expect(stepEvents[0]).toMatchObject({ executionId: "exec-1", stepId: "getMonitor", operationId: "op-getMonitor", status: 200 });
    expect(JSON.stringify(events)).not.toMatch(/authorization|bearer|p50/i);
  });

  it("fails with PROJECT_NOT_SELECTED before calling the API", async () => {
    const { inv, calls } = invoker(() => ok({}));
    const { ctx } = context({ projectId: undefined });
    const env = await run(workflow({ steps: [step({ stepId: "a" })] }), {}, inv, ctx);
    expect(env.status).toBe("error");
    expect(env.error?.code).toBe("PROJECT_NOT_SELECTED");
    expect(env.lineage.projectId).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it("runs unscoped workflows without a project", async () => {
    const { inv } = invoker(() => ok({}));
    const { ctx } = context({ projectId: undefined });
    const env = await run(workflow({ projectScoped: false, steps: [step({ stepId: "a" })] }), {}, inv, ctx);
    expect(env.status).toBe("ok");
  });

  it("rejects invalid inputs and applies defaults", async () => {
    const wf = workflow({
      inputs: {
        type: "object",
        required: ["id"],
        properties: { id: { type: "string" }, limit: { type: "integer", default: 10 } },
      },
      steps: [step({ stepId: "a", parameters: [{ name: "limit", in: "query", value: "$inputs.limit" }] })],
    });
    const { inv, calls } = invoker(() => ok({}));
    const { ctx } = context();

    const bad = await run(wf, { limit: 5 }, inv, ctx);
    expect(bad.error?.code).toBe("INVALID_INPUT");
    expect(calls).toHaveLength(0);

    const good = await run(wf, { id: "x" }, inv, ctx);
    expect(good.status).toBe("ok");
    expect(calls[0].query).toEqual({ limit: "10" });
  });

  it("polls with retry until success criteria pass", async () => {
    let n = 0;
    const wf = workflow({
      steps: [
        step({
          stepId: "poll",
          successCriteria: [{ condition: "$response.body#/state == 'done'" }],
          onFailure: [{ type: "retry", retryAfter: 0, retryLimit: 5 }],
          outputs: { state: "$response.body#/state" },
        }),
      ],
      outputs: { state: "$steps.poll.outputs.state" },
    });
    const { inv } = invoker(() => ok({ state: ++n < 3 ? "running" : "done" }));
    const env = await run(wf, {}, inv, context().ctx);
    expect(env.status).toBe("ok");
    expect(env.data).toEqual({ state: "done" });
    expect(env.quality.retries).toBe(2);
    expect(env.lineage.operations.map((o) => o.attempt)).toEqual([1, 2, 3]);
  });

  it("stops with RETRY_LIMIT when retries are exhausted", async () => {
    const wf = workflow({
      steps: [
        step({
          stepId: "poll",
          successCriteria: [{ condition: "$response.body#/state == 'done'" }],
          onFailure: [{ type: "retry", retryAfter: 0, retryLimit: 2 }],
        }),
      ],
    });
    const { inv, calls } = invoker(() => ok({ state: "running" }));
    const env = await run(wf, {}, inv, context().ctx);
    expect(env.error?.code).toBe("RETRY_LIMIT");
    expect(calls).toHaveLength(3);
  });

  it("keeps the Result ID of a started run when the poll gives up (RETRY_LIMIT)", async () => {
    const wf = workflow({
      inputs: { type: "object", required: ["monitorId"], properties: { monitorId: { type: "string" } } },
      steps: [
        step({
          stepId: "run",
          method: "POST",
          pathTemplate: "/monitors/{id}/run",
          parameters: [{ name: "id", in: "path", value: "$inputs.monitorId" }],
          outputs: { resultId: "$response.body#/result_id" },
        }),
        step({
          stepId: "collect",
          pathTemplate: "/results/{key}",
          parameters: [{ name: "key", in: "path", value: "$steps.run.outputs.resultId" }],
          successCriteria: [{ condition: "$response.body#/state == 'done'" }],
          onFailure: [{ type: "retry", retryAfter: 0, retryLimit: 2 }],
        }),
      ],
      outputs: { resultId: "$steps.run.outputs.resultId" },
      lineage: { monitorId: "$inputs.monitorId", resultId: "$steps.run.outputs.resultId" },
      summaryTemplate: "Ran monitor {$inputs.monitorId}; result {$steps.run.outputs.resultId}.",
    });
    const { inv, calls } = invoker((req) => (req.operationId === "op-run" ? ok({ result_id: "r1" }) : ok({ state: "running" })));
    const env = await run(wf, { monitorId: "m1" }, inv, context().ctx);

    expect(env.status).toBe("error");
    expect(env.error?.code).toBe("RETRY_LIMIT");
    expect(env.data).toEqual({ resultId: "r1" });
    expect(env.lineage.sourceIds).toEqual({ monitorId: "m1", resultId: "r1" });
    // The failure marker stays in front of the template so the summary never reads like a success.
    expect(env.summary).toMatch(/^wf failed: Step "collect" still failing after 2 retries/);
    expect(env.summary).toMatch(/Ran monitor m1; result r1\.$/);
    expect(env.warnings).toContainEqual(expect.objectContaining({ code: "PARTIAL_RESULT" }));
    expect(calls).toHaveLength(4);
  });

  it("returns STEP_FAILED with a sanitized upstream detail", async () => {
    const wf = workflow({ steps: [step({ stepId: "a", successCriteria: [{ condition: "$statusCode == 200" }] })] });
    const { inv } = invoker(() => ({ status: 403, body: { message: "forbidden", access_token: "SECRET-TOKEN" } }));
    const env = await run(wf, {}, inv, context().ctx);
    expect(env.error).toMatchObject({ code: "STEP_FAILED", stepId: "a", operationId: "op-a", httpStatus: 403 });
    expect(env.error?.detail).toContain("forbidden");
    expect(env.error?.detail).not.toContain("SECRET-TOKEN");
    expect(env.data).toEqual({});
  });

  it("reports an unknown run state, not \"no run started\", when the trigger itself fails", async () => {
    const wf = workflow({
      inputs: { type: "object", required: ["monitorId"], properties: { monitorId: { type: "string" } } },
      steps: [
        step({
          stepId: "run",
          method: "POST",
          pathTemplate: "/monitors/{id}/run",
          parameters: [{ name: "id", in: "path", value: "$inputs.monitorId" }],
          outputs: { resultId: "$response.body#/result_id" },
        }),
      ],
      outputs: { resultId: "$steps.run.outputs.resultId" },
      lineage: { monitorId: "$inputs.monitorId", resultId: "$steps.run.outputs.resultId" },
    });
    const { inv } = invoker(() => ({ status: 500, body: {} }));
    const env = await run(wf, { monitorId: "m1" }, inv, context().ctx);

    expect(env.status).toBe("error");
    expect(env.error?.code).toBe("STEP_FAILED");
    expect(env.data).toEqual({});
    expect(env.lineage.sourceIds).toEqual({ monitorId: "m1" });
    expect(env.summary).toMatch(/^wf failed: /);
    expect(env.warnings).toContainEqual(expect.objectContaining({ code: "NO_RESULTS" }));
    expect(env.warnings).toContainEqual(expect.objectContaining({ code: "LINEAGE_UNRESOLVED" }));
    expect(JSON.stringify(env)).not.toContain("r1");
    const noResults = env.warnings.find((w) => w.code === "NO_RESULTS")!;
    expect(noResults.message).toMatch(/No result id was received/);
    expect(noResults.message).toMatch(/state of any run is unknown/);
    expect(noResults.message).not.toMatch(/no run was started/i);
  });

  it("does not claim PARTIAL_RESULT when no step succeeded, even if an output resolves", async () => {
    const wf = workflow({
      inputs: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
      steps: [step({ stepId: "a", successCriteria: [{ condition: "$statusCode == 200" }] })],
      outputs: { id: "$inputs.id" },
    });
    const { inv } = invoker(() => ({ status: 500, body: {} }));
    const env = await run(wf, { id: "x" }, inv, context().ctx);
    expect(env.data).toEqual({ id: "x" });
    expect(env.warnings.map((w) => w.code)).not.toContain("PARTIAL_RESULT");
    expect(env.warnings).toContainEqual(expect.objectContaining({ code: "NO_RESULTS" }));
  });

  it("keeps PARTIAL_RESULT wording neutral about runs", async () => {
    const wf = workflow({
      steps: [
        step({ stepId: "a", outputs: { v: "$response.body#/v" } }),
        step({ stepId: "b", successCriteria: [{ condition: "$statusCode == 200" }] }),
      ],
      outputs: { v: "$steps.a.outputs.v" },
    });
    const { inv } = invoker((req) => (req.operationId === "op-a" ? ok({ v: 1 }) : { status: 500, body: {} }));
    const env = await run(wf, {}, inv, context().ctx);
    const partial = env.warnings.find((w) => w.code === "PARTIAL_RESULT")!;
    expect(partial.message).toMatch(/Some steps may have completed/);
    expect(partial.message).not.toMatch(/\brun\b.*\bstarted\b.*\bmonitor/i);
  });

  it("warns on the error path when a workflow has only transforms, and says they were skipped", async () => {
    const wf = workflow({
      steps: [step({ stepId: "a", successCriteria: [{ condition: "$statusCode == 200" }] })],
      transforms: { n: { name: "count", args: { items: "$steps.a.outputs.v" } } },
    });
    const { inv } = invoker(() => ({ status: 500, body: {} }));
    const env = await run(wf, {}, inv, context().ctx);
    const w = env.warnings.find((x) => x.code === "NO_RESULTS")!;
    expect(w.message).toMatch(/Transforms .* not run/);
  });

  it("skips lineage resolution when no step executed", async () => {
    const wf = workflow({
      inputs: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
      steps: [step({ stepId: "a" })],
      lineage: { id: "$inputs.id" },
    });
    const { inv, calls } = invoker(() => ok({}));
    const invalid = await run(wf, {}, inv, context().ctx);
    expect(invalid.error?.code).toBe("INVALID_INPUT");
    expect(invalid.warnings.map((w) => w.code)).not.toContain("LINEAGE_UNRESOLVED");
    const noProject = await run(wf, { id: "x" }, inv, context({ projectId: undefined }).ctx);
    expect(noProject.error?.code).toBe("PROJECT_NOT_SELECTED");
    expect(noProject.warnings.map((w) => w.code)).not.toContain("LINEAGE_UNRESOLVED");
    expect(calls).toHaveLength(0);
  });

  it("still returns an envelope when partial output resolution hits an unexpected error", async () => {
    const wf = workflow({
      steps: [step({ stepId: "a", successCriteria: [{ condition: "$statusCode == 200" }] })],
      outputs: { bad: "$bogus.x" },
    });
    const { inv } = invoker(() => ({ status: 500, body: {} }));
    const { ctx, events } = context();
    const env = await run(wf, {}, inv, ctx);
    expect(env.status).toBe("error");
    expect(env.data).toEqual({});
    expect(events).toContainEqual(expect.objectContaining({ event: "workflow.partial_resolution_error" }));
  });

  it("fails closed on an unresolved expression", async () => {
    const wf = workflow({ steps: [step({ stepId: "a", outputs: { id: "$response.body#/missing" } })] });
    const { inv } = invoker(() => ok({ present: 1 }));
    const env = await run(wf, {}, inv, context().ctx);
    expect(env.error?.code).toBe("UNRESOLVED_EXPRESSION");
    expect(env.error?.message).toContain("$response.body#/missing");
  });

  it("marks the run partial when onFailure ends the workflow", async () => {
    const wf = workflow({
      steps: [
        step({ stepId: "a", successCriteria: [{ condition: "$statusCode == 200" }], onFailure: [{ type: "end" }] }),
        step({ stepId: "b" }),
      ],
    });
    const { inv, calls } = invoker(() => ({ status: 404, body: {} }));
    const env = await run(wf, {}, inv, context().ctx);
    expect(env.status).toBe("partial");
    expect(env.warnings[0]).toMatchObject({ code: "STEP_FAILED_HANDLED", stepId: "a" });
    expect(calls).toHaveLength(1);
  });

  it("enforces the executed-step limit against goto loops", async () => {
    const wf = workflow({
      limits: { ...DEFAULT_LIMITS, maxSteps: 4 },
      steps: [step({ stepId: "a", onSuccess: [{ type: "goto", stepId: "a" }] })],
    });
    const { inv, calls } = invoker(() => ok({}));
    const env = await run(wf, {}, inv, context().ctx);
    expect(env.error?.code).toBe("STEP_LIMIT");
    expect(calls).toHaveLength(4);
  });

  it("maps transport failures (timeout, oversize) to envelope errors", async () => {
    const wf = workflow({ steps: [step({ stepId: "a" })] });
    for (const code of ["TIMEOUT", "RESPONSE_TOO_LARGE"] as const) {
      const { inv } = invoker(() => {
        throw new TransportError(code, "boom");
      });
      const env = await run(wf, {}, inv, context().ctx);
      expect(env.error).toMatchObject({ code, stepId: "a", operationId: "op-a" });
    }
  });

  it("passes step timeout and size limits to the transport", async () => {
    const wf = workflow({ steps: [step({ stepId: "a" })], limits: { ...DEFAULT_LIMITS, maxResponseBytes: 1234 } });
    const { inv, calls } = invoker(() => ok({}));
    await run(wf, {}, inv, context().ctx);
    expect(calls[0].maxResponseBytes).toBe(1234);
    expect(calls[0].signal).toBeInstanceOf(AbortSignal);
  });

  it("reports TRANSFORM_FAILED for bad transform input", async () => {
    const wf = workflow({
      steps: [step({ stepId: "a", outputs: { v: "$response.body#/value" } })],
      transforms: { n: { name: "count", args: { items: "$steps.a.outputs.v" } } },
    });
    const { inv } = invoker(() => ok({ value: "not-an-array" }));
    const env = await run(wf, {}, inv, context().ctx);
    expect(env.error?.code).toBe("TRANSFORM_FAILED");
  });

  it("never lets an unexpected exception escape", async () => {
    const wf = workflow({ steps: [step({ stepId: "a" })] });
    const { inv } = invoker(() => {
      throw new Error("kaboom with internal details");
    });
    const env = await run(wf, {}, inv, context().ctx);
    expect(env.error).toEqual({ code: "INTERNAL_ERROR", message: "Unexpected error while executing the workflow" });
  });

  describe("pagination", () => {
    const PAG = {
      itemsPointer: "/data",
      nextCursorPointer: "/meta/next_cursor",
      morePointer: "/meta/more",
      cursorParameter: "cursor",
      maxPages: 5,
      maxItems: 100,
    };
    const paged = (over: Partial<typeof PAG> = {}) =>
      workflow({
        steps: [
          step({
            stepId: "list",
            parameters: [{ name: "limit", in: "query", value: 2 }],
            pagination: { ...PAG, ...over },
            successCriteria: [{ condition: "$statusCode == 200" }],
            outputs: { items: "$response.body#/data", projectId: "$response.body#/meta/project_id" },
          }),
        ],
        outputs: { items: "$steps.list.outputs.items" },
      });
    const pages: Record<string, unknown> = {
      "": { data: [1, 2], meta: { next_cursor: "c2", more: true, project_id: "p" } },
      c2: { data: [3, 4], meta: { next_cursor: "c3", more: true, project_id: "p" } },
      c3: { data: [5], meta: { next_cursor: null, more: false, project_id: "p" } },
    };

    it("merges pages and records page numbers in lineage and logs", async () => {
      const { inv, calls } = invoker((req) => ok(pages[req.query.cursor ?? ""]));
      const { ctx, events } = context();
      const env = await run(paged(), {}, inv, ctx);
      expect(env.status).toBe("ok");
      expect(env.data.items).toEqual([1, 2, 3, 4, 5]);
      expect(calls.map((c) => c.query)).toEqual([{ limit: "2" }, { limit: "2", cursor: "c2" }, { limit: "2", cursor: "c3" }]);
      expect(env.lineage.operations.map((o) => o.page)).toEqual([1, 2, 3]);
      expect(events.filter((e) => e.event === "step.page").map((e) => e.page)).toEqual([2, 3]);
    });

    it("stops when the more flag is false even if a cursor is present", async () => {
      const { inv, calls } = invoker(() => ok({ data: [1], meta: { next_cursor: "again", more: false, project_id: "p" } }));
      const env = await run(paged(), {}, inv, context().ctx);
      expect(env.status).toBe("ok");
      expect(calls).toHaveLength(1);
    });

    it("rejects a repeated cursor", async () => {
      const { inv } = invoker(() => ok({ data: [1], meta: { next_cursor: "same", more: true } }));
      const env = await run(paged(), {}, inv, context().ctx);
      expect(env.error).toMatchObject({ code: "PAGINATION_FAILED", stepId: "list" });
      expect(env.error?.message).toMatch(/cursor repeated/);
    });

    it("rejects malformed pages", async () => {
      const { inv } = invoker((req) => (req.query.cursor ? ok({ data: "nope", meta: {} }) : ok(pages[""])));
      const env = await run(paged(), {}, inv, context().ctx);
      expect(env.error?.code).toBe("PAGINATION_FAILED");
      expect(env.error?.message).toMatch(/no array at \/data/);
    });

    it("rejects a failed page", async () => {
      const { inv } = invoker((req) => (req.query.cursor ? { status: 500, body: {} } : ok(pages[""])));
      const env = await run(paged(), {}, inv, context().ctx);
      expect(env.error).toMatchObject({ code: "PAGINATION_FAILED", httpStatus: 500 });
    });

    it("rejects exceeding maxPages or maxItems instead of truncating", async () => {
      const { inv } = invoker((req) => ok(pages[req.query.cursor ?? ""]));
      expect((await run(paged({ maxPages: 2 }), {}, inv, context().ctx)).error?.message).toMatch(/more than 2 pages/);
      expect((await run(paged({ maxItems: 3 }), {}, inv, context().ctx)).error?.message).toMatch(/more than 3 items/);
    });

    it("counts every page against maxRequests", async () => {
      const { inv } = invoker((req) => ok(pages[req.query.cursor ?? ""]));
      const env = await run({ ...paged(), limits: { ...DEFAULT_LIMITS, maxRequests: 2 } }, {}, inv, context().ctx);
      expect(env.error?.code).toBe("REQUEST_LIMIT");
    });
  });

  it("omits fields bound to absent optional inputs and fills nested defaults", async () => {
    const wf = workflow({
      inputs: {
        type: "object",
        required: ["from"],
        properties: {
          from: { type: "string" },
          locations: { type: "array", items: { type: "string" } },
          tag: { type: "string" },
          opts: { type: "object", default: {}, properties: { size: { type: "integer", default: 7 } } },
        },
      },
      optionalInputs: ["locations", "tag"],
      steps: [
        step({
          stepId: "q",
          method: "POST",
          parameters: [{ name: "tag", in: "query", value: "$inputs.tag" }],
          requestBody: { payload: { from: "$inputs.from", locations: "$inputs.locations", size: "$inputs.opts.size" } },
        }),
      ],
    });
    const { inv, calls } = invoker(() => ok({}));
    const env = await run(wf, { from: "t0" }, inv, context().ctx);
    expect(env.status).toBe("ok");
    expect(calls[0].body).toEqual({ from: "t0", size: 7 });
    expect(calls[0].query).toEqual({});

    await run(wf, { from: "t0", locations: ["a"], tag: "x" }, inv, context().ctx);
    expect(calls[1].body).toEqual({ from: "t0", locations: ["a"], size: 7 });
    expect(calls[1].query).toEqual({ tag: "x" });
  });

  it("still fails closed when a required value is absent", async () => {
    const wf = workflow({
      steps: [step({ stepId: "q", requestBody: { payload: { x: "$inputs.missing" } } })],
    });
    const { inv } = invoker(() => ok({}));
    const env = await run(wf, {}, inv, context().ctx);
    expect(env.error?.code).toBe("UNRESOLVED_EXPRESSION");
  });
});
