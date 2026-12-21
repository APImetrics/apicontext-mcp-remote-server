import { Validator } from "@cfworker/json-schema";
import { TransportError, WorkflowError, sanitizeDetail } from "./errors";
import { collectExpressions, evaluateCondition, isAbsentOptionalInput, parseExpression, resolveStrict, type ExpressionScope } from "./expressions";
import { TRANSFORMS, TransformInputError } from "./transforms/registry";
import { DERIVATIONS, DerivationInputError } from "./derived/registry";
import type {
  ErrorCode,
  EnvelopeWarning,
  ExecutionContext,
  JsonSchema,
  JsonSchemaObject,
  ManifestAction,
  ManifestStep,
  ManifestWorkflow,
  OperationInvoker,
  OperationLineage,
  OperationRequest,
  OperationResponse,
  PaginationSpec,
  WorkflowEnvelope,
} from "./types";

/**
 * Execute one compiled workflow. Always returns an envelope — failures become
 * status "error" with a sanitized error, never a thrown exception.
 *
 * Bounded by the workflow's limits (per-step and whole-workflow timeouts, step
 * count, request count, retries, response size, pagination caps). Emits one
 * structured log line per request.
 */
export async function executeWorkflow(
  wf: ManifestWorkflow,
  specVersion: string,
  rawInputs: Record<string, unknown>,
  invoker: OperationInvoker,
  ctx: ExecutionContext,
): Promise<WorkflowEnvelope> {
  const { limits } = wf;
  const startedAt = Date.now();
  const deadline = startedAt + limits.workflowTimeoutMs;
  const executedAt = ctx.now().toISOString();
  const optional = new Set(wf.optionalInputs ?? []);

  const operations: OperationLineage[] = [];
  const warnings: EnvelopeWarning[] = [];
  const attempted = new Set<string>();
  const succeeded = new Set<string>();
  const retryCounts = new Map<string, number>();
  let totalRetries = 0;
  let stepsExecuted = 0;
  let requests = 0;
  let partial = false;
  let timedOut = false;

  const base = (): Omit<WorkflowEnvelope, "status" | "data" | "summary"> => ({
    warnings,
    quality: {
      completeness: attempted.size ? round(succeeded.size / attempted.size) : 0,
      stepsSucceeded: succeeded.size,
      stepsAttempted: attempted.size,
      retries: totalRetries,
    },
    lineage: {
      projectId: ctx.projectId ?? null,
      workflowId: wf.workflowId,
      workflowVersion: wf.workflowVersion,
      specVersion,
      executedAt,
      executionId: ctx.executionId,
      operations,
      sourceIds: {},
    },
    execution: { durationMs: Date.now() - startedAt, stepsExecuted, timedOut },
    artifacts: [],
  });

  const log = (event: Record<string, unknown>) =>
    ctx.logger.log({ executionId: ctx.executionId, workflowId: wf.workflowId, projectId: ctx.projectId, ...event });

  /** Every HTTP request goes through here: budget, deadline, transport errors, logs. */
  const send = async (step: ManifestStep, req: Omit<OperationRequest, "signal">, attempt: number, page?: number) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      timedOut = true;
      throw new WorkflowError("TIMEOUT", `Workflow exceeded ${limits.workflowTimeoutMs} ms`, { stepId: step.stepId });
    }
    if (++requests > limits.maxRequests) {
      throw new WorkflowError("REQUEST_LIMIT", `Exceeded ${limits.maxRequests} requests`, {
        stepId: step.stepId,
        operationId: step.operationId,
      });
    }
    const t0 = Date.now();
    let res: OperationResponse;
    try {
      res = await invoker.invoke({ ...req, signal: AbortSignal.timeout(Math.min(limits.stepTimeoutMs, remaining)) });
    } catch (e) {
      if (e instanceof TransportError) {
        if (e.code === "TIMEOUT" && Date.now() >= deadline) timedOut = true;
        log({ event: "step.error", stepId: step.stepId, operationId: step.operationId, attempt, page, code: e.code, durationMs: Date.now() - t0 });
        throw new WorkflowError(e.code, `Step "${step.stepId}"${page ? ` page ${page}` : ""}: ${e.message}`, {
          stepId: step.stepId,
          operationId: step.operationId,
        });
      }
      throw e;
    }
    operations.push({ stepId: step.stepId, operationId: step.operationId, status: res.status, attempt, ...(page ? { page } : {}) });
    log({
      event: page && page > 1 ? "step.page" : "step.end",
      stepId: step.stepId,
      operationId: step.operationId,
      method: step.method,
      path: step.pathTemplate,
      status: res.status,
      attempt,
      ...(page ? { page } : {}),
      durationMs: Date.now() - t0,
    });
    return res;
  };

  // Accumulates as steps run; the error path reads whatever resolved so far.
  const scope: ExpressionScope = { inputs: {}, derived: {}, steps: {} };

  try {
    if (wf.projectScoped && !ctx.projectId) {
      throw new WorkflowError(
        "PROJECT_NOT_SELECTED",
        `No project selected. Call select_project before running ${wf.workflowId}.`,
      );
    }

    scope.inputs = validateInputs(wf.inputs, rawInputs);
    for (const [key, ref] of Object.entries(wf.derived ?? {})) {
      const args = resolveStrict(ref.args, scope, { field: `x-apicontext-derived-inputs.${key}` }, optional) as Record<string, unknown>;
      try {
        scope.derived![key] = DERIVATIONS.get(ref.name)!.derive(args, { now: ctx.now });
      } catch (e) {
        if (e instanceof DerivationInputError) throw new WorkflowError("INVALID_INPUT", e.message);
        throw e;
      }
    }
    const byId = new Map(wf.steps.map((s) => [s.stepId, s]));
    let current: ManifestStep | undefined = wf.steps[0];

    log({ event: "workflow.start" });

    while (current) {
      if (stepsExecuted >= limits.maxSteps) {
        throw new WorkflowError("STEP_LIMIT", `Exceeded ${limits.maxSteps} executed steps`, { stepId: current.stepId });
      }
      stepsExecuted++;
      attempted.add(current.stepId);
      const attempt = (retryCounts.get(current.stepId) ?? 0) + 1;

      // Parameters and bodies may not see the previous step's $response.
      scope.response = undefined;
      const req = buildRequest(current, scope, optional, ctx.projectId, limits.maxResponseBytes);
      let res = await send(current, req, attempt, current.pagination ? 1 : undefined);
      scope.response = { statusCode: res.status, body: res.body };

      const ok = current.successCriteria.length
        ? current.successCriteria.every((c) => evaluateCondition(c.condition, scope))
        : res.status >= 200 && res.status < 300;

      if (ok && current.pagination) {
        const step = current;
        res = await paginate(step, step.pagination!, req, res, (pageReq, page) => send(step, pageReq, attempt, page));
        scope.response = { statusCode: res.status, body: res.body };
      }

      if (ok) {
        succeeded.add(current.stepId);
        scope.steps[current.stepId] = resolveOutputs(current.outputs, scope, current.stepId);
      }

      const action = pickAction(ok ? current.onSuccess : current.onFailure, scope);

      if (!ok) {
        if (!action) {
          throw new WorkflowError(
            "STEP_FAILED",
            `Step "${current.stepId}" returned HTTP ${res.status}, which its success criteria do not accept`,
            { stepId: current.stepId, operationId: current.operationId, httpStatus: res.status, body: res.body },
          );
        }
        if (action.type === "retry") {
          const count = (retryCounts.get(current.stepId) ?? 0) + 1;
          const limit = Math.min(action.retryLimit ?? 1, limits.maxRetriesPerStep);
          if (count > limit || totalRetries + 1 > limits.maxTotalRetries) {
            throw new WorkflowError(
              "RETRY_LIMIT",
              `Step "${current.stepId}" still failing after ${count - 1} retries (HTTP ${res.status})`,
              { stepId: current.stepId, operationId: current.operationId, httpStatus: res.status, body: res.body },
            );
          }
          const waitMs = (action.retryAfter ?? 0) * 1000;
          if (Date.now() + waitMs >= deadline) {
            timedOut = true;
            throw new WorkflowError("TIMEOUT", `Workflow would exceed ${limits.workflowTimeoutMs} ms while waiting to retry`, {
              stepId: current.stepId,
            });
          }
          retryCounts.set(current.stepId, count);
          totalRetries++;
          log({ event: "step.retry", stepId: current.stepId, operationId: current.operationId, retry: count, waitMs });
          if (waitMs) await sleep(waitMs);
          current = byId.get(action.stepId ?? current.stepId);
          continue;
        }
        // Failure handled by end/goto: the workflow continues but is partial.
        partial = true;
        warnings.push({
          code: "STEP_FAILED_HANDLED",
          message: `Step "${current.stepId}" returned HTTP ${res.status}; handled by onFailure ${action.type}`,
          stepId: current.stepId,
        });
      }

      if (action?.type === "end") break;
      if (action?.type === "goto") {
        current = byId.get(action.stepId!);
        continue;
      }
      current = wf.steps[wf.steps.indexOf(current) + 1];
    }

    // Workflow outputs never see a step's $response.
    scope.response = undefined;
    const data = resolveOutputs(wf.outputs, scope);
    for (const [key, ref] of Object.entries(wf.transforms)) {
      const args = resolveStrict(ref.args, scope, { field: `x-apicontext-transforms.${key}` }, optional) as Record<string, unknown>;
      try {
        data[key] = await TRANSFORMS.get(ref.name)!.apply(args);
      } catch (e) {
        const message = e instanceof TransformInputError ? e.message : `transform "${ref.name}" failed`;
        throw new WorkflowError("TRANSFORM_FAILED", message);
      }
    }

    const envelope: WorkflowEnvelope = {
      status: partial ? "partial" : "ok",
      data,
      summary: "",
      ...base(),
    };
    envelope.lineage.sourceIds = resolveLineage(wf, scope, warnings);
    envelope.summary = renderSummary(wf, scope, envelope, warnings);
    log({ event: "workflow.end", status: envelope.status, durationMs: envelope.execution.durationMs, stepsExecuted, requests });
    return envelope;
  } catch (e) {
    const err = toEnvelopeError(e);
    log({
      event: "workflow.error",
      code: err.code,
      stepId: err.stepId,
      operationId: err.operationId,
      httpStatus: err.httpStatus,
      // Internal-only diagnostic for unexpected failures; never returned to the client.
      internal: e instanceof WorkflowError ? undefined : String(e),
    });
    // Best-effort partial resolution: outputs and lineage from steps that already
    // succeeded survive the error, so a run that was started keeps its Result ID.
    // Transforms summarize a completed result and are skipped on this path.
    scope.response = undefined;
    let data: Record<string, unknown> = {};
    try {
      data = resolveOutputsPartial(wf.outputs, scope);
    } catch (resolveError) {
      // Only an unexpected (non-WorkflowError) failure lands here. The envelope contract is never to throw,
      // so report what we have and log the cause.
      log({ event: "workflow.partial_resolution_error", internal: String(resolveError) });
    }
    const envelope: WorkflowEnvelope = {
      status: "error",
      data,
      summary: "",
      ...base(),
      error: err,
    };
    // With no step executed (bad input, no project selected) there is nothing to trace; resolving lineage
    // would only add LINEAGE_UNRESOLVED noise.
    if (stepsExecuted > 0) envelope.lineage.sourceIds = resolveLineage(wf, scope, warnings);
    envelope.summary = renderErrorSummary(wf, scope, `${wf.workflowId} failed: ${err.message}`);
    if (Object.keys(wf.outputs).length > 0 || Object.keys(wf.transforms).length > 0) {
      const transformsNote =
        Object.keys(wf.transforms).length > 0 ? " Transforms summarize a completed result and were not run." : "";
      warnings.push(
        succeeded.size > 0 && Object.keys(data).length > 0
          ? {
              code: "PARTIAL_RESULT",
              message: `Steps before the failure produced results, included in data. Some steps may have completed and any work they started may still be in progress; check before repeating it.${transformsNote}`,
            }
          : {
              code: "NO_RESULTS",
              message: `The workflow failed before producing any of its declared results. No result id was received, so the state of any run is unknown; check before retrying.${transformsNote}`,
            },
      );
    }
    return envelope;
  }
}

/**
 * Follow cursor pages after a successful first page. Returns a merged response
 * whose items array (at itemsPointer) holds every page's items; the other
 * fields come from the last page. Fails closed on repeated cursors, malformed
 * pages, failed pages, and exceeded page/item caps.
 */
async function paginate(
  step: ManifestStep,
  spec: PaginationSpec,
  firstReq: Omit<OperationRequest, "signal">,
  firstRes: OperationResponse,
  fetchPage: (req: Omit<OperationRequest, "signal">, page: number) => Promise<OperationResponse>,
): Promise<OperationResponse> {
  const fail = (message: string, status?: number, body?: unknown): never => {
    throw new WorkflowError("PAGINATION_FAILED", `Step "${step.stepId}": ${message}`, {
      stepId: step.stepId,
      operationId: step.operationId,
      httpStatus: status,
      body,
    });
  };
  const readPage = (body: unknown, page: number) => {
    const items = getPointer(body, spec.itemsPointer);
    if (!Array.isArray(items)) fail(`page ${page} has no array at ${spec.itemsPointer}`);
    const cursor = getPointer(body, spec.nextCursorPointer);
    if (cursor !== undefined && cursor !== null && typeof cursor !== "string") {
      fail(`page ${page} cursor at ${spec.nextCursorPointer} is not a string`);
    }
    const more = spec.morePointer ? getPointer(body, spec.morePointer) : undefined;
    const done = cursor === undefined || cursor === null || cursor === "" || more === false;
    return { items: items as unknown[], cursor: done ? undefined : (cursor as string) };
  };

  let { items: all, cursor } = readPage(firstRes.body, 1);
  let last = firstRes;
  const seen = new Set<string>();
  let page = 1;

  while (cursor !== undefined) {
    if (seen.has(cursor)) fail(`cursor repeated on page ${page + 1}`);
    seen.add(cursor);
    if (page >= spec.maxPages) fail(`more than ${spec.maxPages} pages`);
    page++;
    last = await fetchPage({ ...firstReq, query: { ...firstReq.query, [spec.cursorParameter]: cursor } }, page);
    if (last.status < 200 || last.status >= 300) fail(`page ${page} returned HTTP ${last.status}`, last.status, last.body);
    const next = readPage(last.body, page);
    all = all.concat(next.items);
    if (all.length > spec.maxItems) fail(`more than ${spec.maxItems} items`);
    cursor = next.cursor;
  }
  if (all.length > spec.maxItems) fail(`more than ${spec.maxItems} items`);

  return { status: last.status, body: setPointer(last.body, spec.itemsPointer, all) };
}

/**
 * A path parameter's value as one path segment. encodeURIComponent escapes "/", "?", "#" and "%", but leaves "." and
 * ".." alone, and the URL the transport builds resolves those as dot-segments: a value of ".." would move the request
 * to a different path of the API with the same method. Empty would leave "//", another path again. All three are
 * refused; nothing the API names an id is any of them. `code` says whose value it was: the caller's input
 * (INVALID_INPUT, the default) or something the API returned.
 */
export function pathSegment(name: string, value: string, code: ErrorCode = "INVALID_INPUT"): string {
  if (value === "" || value === "." || value === "..") {
    throw new WorkflowError(code, `Path parameter "${name}" cannot be ${value === "" ? "empty" : `"${value}"`}`);
  }
  return encodeURIComponent(value);
}

/**
 * Whether a parameter's value comes, in any part, from the API: an expression on a step's output or a response,
 * whatever its spelling (single, template or pointer form). Inputs, and values derived from them, are the caller's.
 */
function fromUpstream(value: unknown): boolean {
  return collectExpressions(value).some((e) => {
    try {
      const { root } = parseExpression(e);
      return root === "steps" || root === "responseBody" || root === "statusCode";
    } catch {
      return false;
    }
  });
}

function buildRequest(
  step: ManifestStep,
  scope: ExpressionScope,
  optional: ReadonlySet<string>,
  projectId: string | undefined,
  maxResponseBytes: number,
): Omit<OperationRequest, "signal"> {
  let path = step.pathTemplate;
  const query: Record<string, string> = {};
  const headers: Record<string, string> = {};

  for (const p of step.parameters) {
    // A query/header parameter bound to an absent optional input is omitted.
    if (p.in !== "path" && isAbsentOptionalInput(p.value, scope, optional)) continue;
    const v = resolveStrict(p.value, scope, { stepId: step.stepId, field: `parameter ${p.name}` });
    const s = typeof v === "object" && v !== null ? JSON.stringify(v) : String(v);
    if (p.in === "path") path = path.replace(`{${p.name}}`, pathSegment(p.name, s, fromUpstream(p.value) ? "UPSTREAM_ERROR" : "INVALID_INPUT"));
    else if (p.in === "query") query[p.name] = s;
    else headers[p.name] = s;
  }

  const body = step.requestBody
    ? resolveStrict(step.requestBody.payload, scope, { stepId: step.stepId, field: "requestBody" }, optional)
    : undefined;

  return { operationId: step.operationId, method: step.method, path, query, headers, body, projectId, maxResponseBytes };
}

function resolveOutputs(outputs: Record<string, string>, scope: ExpressionScope, stepId?: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, expr] of Object.entries(outputs)) {
    out[name] = resolveStrict(expr, scope, { stepId, field: `outputs.${name}` });
  }
  return out;
}

/** Like `resolveOutputs`, but keeps the keys that resolve and skips the rest (error path). */
function resolveOutputsPartial(outputs: Record<string, string>, scope: ExpressionScope): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, expr] of Object.entries(outputs)) {
    try {
      out[name] = resolveStrict(expr, scope, { field: `outputs.${name}` });
    } catch (e) {
      // An unresolved output is expected here; PARTIAL_RESULT / NO_RESULTS on the error envelope report it.
      if (!(e instanceof WorkflowError)) throw e;
    }
  }
  return out;
}

function pickAction(actions: ManifestAction[], scope: ExpressionScope): ManifestAction | undefined {
  return actions.find((a) => !a.criteria?.length || a.criteria.every((c) => evaluateCondition(c.condition, scope)));
}

function validateInputs(schema: JsonSchemaObject, raw: Record<string, unknown>): Record<string, unknown> {
  const inputs = applyDefaults(schema, structuredClone(raw ?? {})) as Record<string, unknown>;
  const result = new Validator(schema as object, "2020-12", false).validate(inputs);
  if (!result.valid) {
    const reasons = result.errors
      .filter((e) => !["properties", "items", "allOf"].includes(e.keyword))
      .slice(0, 5)
      .map((e) => `${e.instanceLocation.replace(/^#\/?/, "") || "input"}: ${e.error}`);
    throw new WorkflowError("INVALID_INPUT", `Invalid input — ${reasons.join("; ")}`);
  }
  return inputs;
}

/** Fill `default`s recursively through objects and arrays of objects. */
function applyDefaults(schema: JsonSchema, value: unknown): unknown {
  if (schema.type === "object" && value && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    for (const [name, prop] of Object.entries(schema.properties ?? {})) {
      if (obj[name] === undefined && prop.default !== undefined) obj[name] = structuredClone(prop.default);
      if (obj[name] !== undefined) obj[name] = applyDefaults(prop, obj[name]);
    }
    return obj;
  }
  if (schema.type === "array" && Array.isArray(value) && schema.items) {
    return value.map((v) => applyDefaults(schema.items!, v));
  }
  return value;
}

function resolveLineage(wf: ManifestWorkflow, scope: ExpressionScope, warnings: EnvelopeWarning[]): Record<string, unknown> {
  const ids: Record<string, unknown> = {};
  for (const [name, expr] of Object.entries(wf.lineage)) {
    try {
      ids[name] = resolveStrict(expr, scope, { field: `x-apicontext-lineage.${name}` });
    } catch {
      warnings.push({ code: "LINEAGE_UNRESOLVED", message: `Lineage id "${name}" (${expr}) did not resolve` });
    }
  }
  return ids;
}

function renderSummary(
  wf: ManifestWorkflow,
  scope: ExpressionScope,
  env: WorkflowEnvelope,
  warnings: EnvelopeWarning[],
): string {
  const fallback = `${wf.workflowId} ${env.status === "partial" ? "completed partially" : "completed"}: ${env.lineage.operations.length} request(s) in ${env.execution.durationMs} ms.`;
  if (!wf.summaryTemplate) return fallback;
  try {
    return String(resolveStrict(wf.summaryTemplate, scope, { field: "x-apicontext-summary" }));
  } catch {
    warnings.push({ code: "SUMMARY_UNRESOLVED", message: "Summary template did not resolve; using default" });
    return fallback;
  }
}

/**
 * Error-path summary: the failure line, followed by the template when it still resolves, so the summary
 * never reads like a success.
 */
function renderErrorSummary(wf: ManifestWorkflow, scope: ExpressionScope, fallback: string): string {
  if (!wf.summaryTemplate) return fallback;
  try {
    return `${fallback} ${String(resolveStrict(wf.summaryTemplate, scope, { field: "x-apicontext-summary" }))}`;
  } catch {
    return fallback;
  }
}

function toEnvelopeError(e: unknown): NonNullable<WorkflowEnvelope["error"]> {
  if (e instanceof WorkflowError) {
    return {
      code: e.code,
      message: e.message,
      stepId: e.info.stepId,
      operationId: e.info.operationId,
      httpStatus: e.info.httpStatus,
      detail: sanitizeDetail(e.info.body),
    };
  }
  return { code: "INTERNAL_ERROR", message: "Unexpected error while executing the workflow" };
}

function pointerParts(pointer: string): string[] {
  return pointer
    .replace(/^\//, "")
    .split("/")
    .map((k) => k.replace(/~1/g, "/").replace(/~0/g, "~"));
}

function getPointer(value: unknown, pointer: string): unknown {
  let cur = value;
  for (const key of pointerParts(pointer)) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = Array.isArray(cur) ? cur[Number(key)] : (cur as Record<string, unknown>)[key];
  }
  return cur;
}

/** Return a copy of `value` with `pointer` set to `next` (objects only). */
function setPointer(value: unknown, pointer: string, next: unknown): unknown {
  const parts = pointerParts(pointer);
  const root = structuredClone(value) as Record<string, unknown>;
  let cur = root;
  for (const key of parts.slice(0, -1)) cur = cur[key] as Record<string, unknown>;
  cur[parts[parts.length - 1]] = next;
  return root;
}

function round(n: number): number {
  return Math.round(n * 100) / 100;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
