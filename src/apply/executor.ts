/**
 * Manifest execution — applies a configuration plan produced by the
 * `brand_market_monitoring_setup` workflow.
 *
 * Safety model:
 *  - The plan is recomputed against live inventory; it is applied only if its
 *    planHash equals the hash the operator reviewed. Stale or edited plans are
 *    refused.
 *  - Only `create` and `update` actions are executed, in phase order. Nothing
 *    is ever deleted except as compensation for a create made in this run.
 *  - Every request is journaled; each executed action is verified by reading
 *    the resource back; failures optionally trigger compensation.
 *
 * This layer knows the manifest contract and the OperationInvoker. It knows
 * nothing about MCP, sessions or OAuth.
 */
import { executeWorkflow, pathSegment } from "../arazzo/executor";
import { TransportError, WorkflowError, sanitizeDetail } from "../arazzo/errors";
import type {
  EnvelopeError,
  ExecutionContext,
  ManifestWorkflow,
  OperationInvoker,
  OperationLineage,
  OperationRequest,
  WorkflowEnvelope,
} from "../arazzo/types";
import type { ActionRef, ConfigurationPlan, IdRef, PlanAction } from "../arazzo/transforms/planner/types";
import { APPLY_LIMITS, type ApplyData, type ApplyLimits, type ApplyOptions, type JournalEntry, type VerificationResult } from "./types";

/** Operation metadata the executor needs beyond what the plan carries. Exported for scripts/check-spec.ts. */
export const ROUTES: Record<string, { method: string; path: string }> = {
  "create-call": { method: "POST", path: "/api/2/calls/" },
  "update-call": { method: "PUT", path: "/api/2/calls/{call_id}/" },
  "get-call": { method: "GET", path: "/api/2/calls/{call_id}/" },
  "delete-call": { method: "DELETE", path: "/api/2/calls/{call_id}/" },
  "create-browser-monitor": { method: "POST", path: "/api/3/monitors/browser/" },
  "update-browser-monitor": { method: "PUT", path: "/api/3/monitors/browser/{monitor_id}" },
  "read-browser-monitor": { method: "GET", path: "/api/3/monitors/browser/{monitor_id}" },
  "delete-browser-monitor": { method: "DELETE", path: "/api/3/monitors/browser/{monitor_id}" },
  "create-workflow": { method: "POST", path: "/api/2/workflows/" },
  "update-workflow": { method: "POST", path: "/api/2/workflows/{workflow_id}/" },
  "get-workflow": { method: "GET", path: "/api/2/workflows/{workflow_id}/" },
  "delete-workflow": { method: "DELETE", path: "/api/2/workflows/{workflow_id}/" },
  "create-schedule": { method: "POST", path: "/api/3/schedules/" },
  "update-schedule": { method: "PUT", path: "/api/3/schedules/{schedule_id}" },
  "get-schedule": { method: "GET", path: "/api/3/schedules/{schedule_id}" },
  "delete-schedule": { method: "DELETE", path: "/api/3/schedules/{schedule_id}" },
};
const ID_POINTER: Record<string, string> = { schedule: "/meta/id" };
const SET_COMPARED = new Set(["target_ids", "regions", "locations", "tags"]);

export interface ApplyDeps {
  planWorkflow: ManifestWorkflow;
  specVersion: string;
  limits?: Partial<ApplyLimits>;
}

export async function applyPlan(
  desired: Record<string, unknown>,
  opts: ApplyOptions,
  invoker: OperationInvoker,
  ctx: ExecutionContext,
  deps: ApplyDeps,
): Promise<WorkflowEnvelope> {
  const limits = { ...APPLY_LIMITS, ...deps.limits };
  const startedAt = Date.now();
  const deadline = startedAt + limits.totalTimeoutMs;
  const executedAt = ctx.now().toISOString();
  const operations: OperationLineage[] = [];
  const journal: JournalEntry[] = [];
  const verification: VerificationResult[] = [];
  const created: Record<string, string> = {};
  const responses = new Map<string, unknown>();
  let requests = 0;

  const log = (event: Record<string, unknown>) =>
    ctx.logger.log({ executionId: ctx.executionId, tool: "apply_monitoring_plan", projectId: ctx.projectId, ...event });

  const envelope = (
    status: WorkflowEnvelope["status"],
    data: Partial<ApplyData>,
    summary: string,
    error?: EnvelopeError,
  ): WorkflowEnvelope => ({
    status,
    data: {
      planHash: opts.planHash,
      planStatus: "unknown",
      mode: opts.mode,
      alreadyApplied: false,
      executionOrder: [],
      skipped: [],
      journal,
      verification,
      created,
      ...data,
    },
    summary,
    warnings: [],
    quality: {
      completeness: journal.length ? round(journal.filter((j) => j.ok).length / journal.length) : status === "ok" ? 1 : 0,
      stepsSucceeded: journal.filter((j) => j.ok && j.kind !== "compensate").length,
      stepsAttempted: journal.filter((j) => j.kind !== "compensate").length,
      retries: 0,
    },
    lineage: {
      projectId: ctx.projectId ?? null,
      workflowId: "apply_monitoring_plan",
      workflowVersion: deps.planWorkflow.workflowVersion,
      specVersion: deps.specVersion,
      executedAt,
      executionId: ctx.executionId,
      operations,
      sourceIds: { planHash: opts.planHash },
    },
    execution: { durationMs: Date.now() - startedAt, stepsExecuted: journal.length, timedOut: false },
    artifacts: [],
    ...(error ? { error } : {}),
  });

  // 1. Re-plan against live inventory (reuses the read-only workflow).
  const planEnv = await executeWorkflow(deps.planWorkflow, deps.specVersion, desired, invoker, ctx);
  operations.push(...planEnv.lineage.operations);
  if (planEnv.status === "error" || !planEnv.data.configurationPlan) {
    return envelope("error", {}, `Could not compute the plan: ${planEnv.error?.message ?? "unknown error"}`, {
      code: "PLAN_FAILED",
      message: planEnv.error?.message ?? "planning failed",
      detail: planEnv.error?.detail,
    });
  }
  const plan = planEnv.data.configurationPlan as ConfigurationPlan;
  const base = { planStatus: plan.status };
  const actionable = plan.actions.filter((a) => a.disposition === "create" || a.disposition === "update");

  // 2. Gates.
  if (plan.planHash !== opts.planHash) {
    // A successful apply changes the inventory the hash covers, so its own hash is stale on a re-run.
    const nothingToDo = plan.status !== "blocked" && actionable.length === 0;
    return envelope("error", base, "Refused: the plan no longer matches the reviewed planHash.", {
      code: "PLAN_HASH_MISMATCH",
      message: nothingToDo
        ? "Nothing to change: the desired state is already applied. Re-plan to get the current hash."
        : `The live plan hash is ${plan.planHash.slice(0, 12)}…, not ${opts.planHash.slice(0, 12)}…. The inventory or desired state changed since the plan was reviewed; run brand_market_monitoring_setup again and review the new plan.`,
    });
  }
  if (plan.status === "blocked") {
    return envelope("error", base, "Refused: the plan is blocked.", {
      code: "PLAN_BLOCKED",
      message: `The plan has ${plan.conflicts.length} conflict(s) and cannot be applied safely: ${plan.conflicts.map((c) => c.code).join(", ")}.`,
    });
  }
  const updates = actionable.filter((a) => a.disposition === "update");
  if (updates.length && !opts.applyUpdates) {
    return envelope("error", base, "Refused: the plan contains updates to existing resources.", {
      code: "UPDATES_REQUIRE_OPT_IN",
      message: `${updates.length} existing resource(s) would be changed (${updates.map((a) => a.logicalKey).join(", ")}). Review their \`before\` state and re-run with applyUpdates: true to allow this.`,
    });
  }
  const skipped = plan.actions
    .filter((a) => a.disposition === "reuse")
    .map((a) => ({ actionId: a.actionId, disposition: a.disposition, reason: "already matches", resourceId: existingId(a) }));
  const executionOrder = actionable.map((a) => ({
    actionId: a.actionId,
    disposition: a.disposition,
    operationId: a.operationId!,
    resourceType: a.resourceType,
    logicalKey: a.logicalKey,
  }));

  if (actionable.length === 0) {
    return envelope("ok", { ...base, alreadyApplied: true, skipped, executionOrder }, "Nothing to apply: every resource in the plan already exists and matches.");
  }
  if (opts.mode === "dry_run") {
    return envelope("ok", { ...base, skipped, executionOrder }, `Dry run: ${actionable.length} action(s) would be executed in this order; no requests were made.`);
  }

  // 3. Execute.
  const send = async (
    action: PlanAction,
    kind: JournalEntry["kind"],
    operationId: string,
    pathParameters: Record<string, IdRef>,
    body: unknown,
  ): Promise<{ status: number; body: unknown }> => {
    const route = ROUTES[operationId];
    if (!route) throw new WorkflowError("ACTION_FAILED", `Unknown operation "${operationId}" in plan`, { operationId });
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new WorkflowError("TIMEOUT", `Apply exceeded ${limits.totalTimeoutMs} ms`, { operationId });
    if (++requests > limits.maxRequests) throw new WorkflowError("REQUEST_LIMIT", `Exceeded ${limits.maxRequests} requests`, { operationId });

    let path = route.path;
    for (const [name, ref] of Object.entries(pathParameters)) {
      path = path.replace(`{${name}}`, pathSegment(name, String(resolveRefs(ref, responses, action.actionId)), "ACTION_FAILED"));
    }
    const req: OperationRequest = {
      operationId,
      method: route.method,
      path,
      query: {},
      headers: {},
      body: body === null ? undefined : resolveRefs(body, responses, action.actionId),
      projectId: ctx.projectId,
      signal: AbortSignal.timeout(Math.min(limits.requestTimeoutMs, remaining)),
      maxResponseBytes: limits.maxResponseBytes,
    };
    const mutation = route.method !== "GET";
    const t0 = Date.now();
    let res: { status: number; body: unknown };
    try {
      res = await invoker.invoke(req);
    } catch (e) {
      const detail = e instanceof TransportError ? e.message : "transport error";
      journal.push({ actionId: action.actionId, kind, operationId, method: route.method, path, status: 0, durationMs: Date.now() - t0, ok: false, detail });
      log({ event: "apply.error", actionId: action.actionId, operationId, code: e instanceof TransportError ? e.code : "UPSTREAM_ERROR" });
      throw new WorkflowError(e instanceof TransportError ? e.code : "UPSTREAM_ERROR", `${operationId} for ${action.actionId}: ${detail}`, {
        operationId,
      });
    }
    const ok = res.status >= 200 && res.status < 300;
    const idPointer = ID_POINTER[action.resourceType === "schedule" ? "schedule" : ""] ?? "/id";
    const resourceId = ok && mutation ? asString(getPointer(res.body, idPointer)) : undefined;
    operations.push({ stepId: action.actionId, operationId, status: res.status, attempt: 1, mutation, actionId: action.actionId });
    journal.push({
      actionId: action.actionId,
      kind,
      operationId,
      method: route.method,
      path,
      status: res.status,
      resourceId,
      durationMs: Date.now() - t0,
      ok,
      ...(ok ? {} : { detail: sanitizeDetail(res.body) }),
    });
    log({ event: "apply.request", actionId: action.actionId, kind, operationId, method: route.method, path, status: res.status, mutation, durationMs: Date.now() - t0 });
    return res;
  };

  try {
    for (const action of actionable) {
      const res = await send(action, action.disposition as "create" | "update", action.operationId!, action.pathParameters, action.requestBody);
      if (res.status < 200 || res.status >= 300) {
        throw new WorkflowError("ACTION_FAILED", `${action.actionId} (${action.operationId}) returned HTTP ${res.status}`, {
          operationId: action.operationId!,
          httpStatus: res.status,
          body: res.body,
        });
      }
      responses.set(action.actionId, res.body);
      if (action.disposition === "create") {
        const id = asString(getPointer(res.body, action.resourceType === "schedule" ? "/meta/id" : "/id"));
        if (!id) throw new WorkflowError("ACTION_FAILED", `${action.actionId} succeeded but the response has no resource id`, { operationId: action.operationId! });
        created[action.actionId] = id;
      }
    }

    // 4. Verify by reading back.
    for (const action of actionable) {
      const v = action.verification!;
      const res = await send(action, "verify", v.operationId, v.pathParameters, null);
      const resourceId = asString(resolveRefs(Object.values(v.pathParameters)[0], responses, action.actionId));
      const mismatches: VerificationResult["mismatches"] = [];
      if (res.status !== 200) {
        mismatches.push({ pointer: "", expected: "HTTP 200", actual: `HTTP ${res.status}` });
      } else {
        for (const [pointer, expectedRaw] of Object.entries(v.expect)) {
          const expected = resolveRefs(expectedRaw, responses, action.actionId);
          const actual = getPointer(res.body, pointer);
          if (!matches(pointer, expected, actual)) mismatches.push({ pointer, expected, actual });
        }
      }
      verification.push({ actionId: action.actionId, resourceId, ok: mismatches.length === 0, mismatches });
    }
    const failed = verification.filter((v) => !v.ok);
    if (failed.length) {
      throw new WorkflowError("VERIFICATION_FAILED", `${failed.length} resource(s) did not read back as expected: ${failed.map((f) => f.actionId).join(", ")}`);
    }

    const creates = Object.keys(created).length;
    const updated = actionable.length - creates;
    log({ event: "apply.end", status: "ok", creates, updated, requests });
    return envelope(
      "ok",
      { ...base, skipped, executionOrder },
      `Applied plan ${opts.planHash.slice(0, 12)}…: ${creates} created, ${updated} updated, ${skipped.length} reused; all ${actionable.length} verified by read-back.`,
    );
  } catch (e) {
    const err = toError(e);
    log({ event: "apply.failed", code: err.code, message: err.message, mutations: journal.filter((j) => j.ok && j.kind !== "verify").length });

    let compensation: ApplyData["compensation"];
    const mutated = journal.filter((j) => j.ok && (j.kind === "create" || j.kind === "update"));
    if (opts.rollbackOnFailure && mutated.length) {
      const entries: JournalEntry[] = [];
      for (const j of [...mutated].reverse()) {
        const action = actionable.find((a) => a.actionId === j.actionId)!;
        const rb = action.rollback!;
        const recorded = journal.length;
        try {
          const res = await send(action, "compensate", rb.operationId, rb.pathParameters, rb.kind === "restore" ? rb.requestBody : null);
          entries.push(journal[journal.length - 1]);
          if (res.status < 200 || res.status >= 300) log({ event: "apply.compensation_failed", actionId: j.actionId, status: res.status });
        } catch (ce) {
          // send() journals what it sent; one that failed before sending anything (a refused path parameter, the
          // deadline or the request limit) journaled nothing, so the last entry is some earlier, successful one.
          // Record this failure instead, or compensation would be reported complete with the resource still there.
          if (journal.length === recorded) {
            const detail = ce instanceof Error ? ce.message : String(ce);
            journal.push({ actionId: j.actionId, kind: "compensate", operationId: rb.operationId, method: ROUTES[rb.operationId]?.method ?? "", path: "", status: 0, durationMs: 0, ok: false, detail });
            log({ event: "apply.compensation_failed", actionId: j.actionId, status: 0 });
          }
          entries.push(journal[journal.length - 1]);
        }
      }
      compensation = { attempted: true, entries, complete: entries.every((c) => c.ok) };
    } else {
      compensation = { attempted: false, entries: [], complete: false };
    }

    const status: WorkflowEnvelope["status"] = mutated.length && !(compensation.attempted && compensation.complete) ? "partial" : "error";
    const summary =
      status === "partial"
        ? `Apply failed after ${mutated.length} mutation(s); ${compensation.attempted ? "compensation was incomplete" : "no compensation was attempted"}. Review the journal — some resources may remain.`
        : mutated.length
          ? `Apply failed after ${mutated.length} mutation(s); all were compensated.`
          : `Apply failed before any mutation: ${err.message}`;
    return envelope(status, { ...base, skipped, executionOrder, compensation }, summary, err);
  }
}

// ── Helpers ─────────────────────────────────────────────────────────────────

/** The id of the existing resource a `reuse` action matched: its read-back path parameter is that literal id. */
function existingId(action: PlanAction): string | undefined {
  return asString(Object.values(action.verification?.pathParameters ?? {})[0]);
}

function isActionRef(v: unknown): v is ActionRef {
  return Boolean(v && typeof v === "object" && "$actionRef" in v && "pointer" in v);
}

/** Replace `{$actionRef, pointer}` objects with values from earlier responses. */
function resolveRefs(value: unknown, responses: Map<string, unknown>, forAction: string): unknown {
  if (isActionRef(value)) {
    if (!responses.has(value.$actionRef)) {
      throw new WorkflowError("REF_UNRESOLVED", `${forAction} depends on ${value.$actionRef}, which has not produced a response`);
    }
    const resolved = getPointer(responses.get(value.$actionRef), value.pointer);
    if (resolved === undefined) {
      throw new WorkflowError("REF_UNRESOLVED", `${forAction}: ${value.$actionRef} response has nothing at ${value.pointer}`);
    }
    return resolved;
  }
  if (Array.isArray(value)) return value.map((v) => resolveRefs(v, responses, forAction));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolveRefs(v, responses, forAction)]));
  }
  return value;
}

function matches(pointer: string, expected: unknown, actual: unknown): boolean {
  const leaf = pointer.split("/").pop() ?? "";
  if (Array.isArray(expected) && Array.isArray(actual) && SET_COMPARED.has(leaf)) {
    const a = [...expected].map(String).sort();
    const b = [...actual].map(String).sort();
    return a.length === b.length && a.every((x, i) => x === b[i]);
  }
  return JSON.stringify(expected) === JSON.stringify(actual);
}

function getPointer(value: unknown, pointer: string): unknown {
  if (!pointer || pointer === "/") return value;
  let cur = value;
  for (const raw of pointer.replace(/^\//, "").split("/")) {
    const key = raw.replace(/~1/g, "/").replace(/~0/g, "~");
    if (cur === null || typeof cur !== "object") return undefined;
    cur = Array.isArray(cur) ? cur[Number(key)] : (cur as Record<string, unknown>)[key];
  }
  return cur;
}

function asString(v: unknown): string | undefined {
  return typeof v === "string" && v ? v : typeof v === "number" ? String(v) : undefined;
}

function toError(e: unknown): EnvelopeError {
  if (e instanceof WorkflowError) {
    return { code: e.code, message: e.message, operationId: e.info.operationId, httpStatus: e.info.httpStatus, detail: sanitizeDetail(e.info.body) };
  }
  return { code: "INTERNAL_ERROR", message: "Unexpected error while applying the plan" };
}

function round(n: number): number {
  return Math.round(n * 100) / 100;
}
