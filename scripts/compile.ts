/**
 * Arazzo → manifest compiler (pure; used by build-workflows.ts and tests).
 *
 * Validates each document against the supported Arazzo subset, resolves every
 * operationId against the pinned OpenAPI snapshot, statically checks every
 * runtime expression, derives MCP annotations, and emits a compact manifest.
 * Fails closed: anything unsupported is an error naming file › workflow › step.
 */
import { createHash } from "node:crypto";
import { parse as parseYaml } from "yaml";
import {
  collectExpressions,
  parseCondition,
  parseExpression,
  ExpressionSyntaxError,
} from "../src/arazzo/expressions";
import { DEFAULT_LIMITS, LIMIT_KEYS, MAX_LIMITS, MAX_PAGES, MAX_PAGINATED_ITEMS } from "../src/arazzo/limits";
import { TRANSFORMS } from "../src/arazzo/transforms/registry";
import { DERIVATIONS } from "../src/arazzo/derived/registry";
import type {
  JsonSchemaObject,
  Limits,
  Manifest,
  ManifestAction,
  ManifestParameter,
  ManifestStep,
  ManifestWorkflow,
  PaginationSpec,
  TransformRef,
} from "../src/arazzo/types";

export interface CompileInput {
  specText: string;
  /** POST/PUT/… operationIds reviewed as read-only queries. */
  readOnlyAllowlist: string[];
  documents: { file: string; text: string }[];
}

export interface OperationSummary {
  operationId: string;
  method: string;
  path: string;
  summary?: string;
  description?: string;
  tags: string[];
  readOnly: boolean;
  /** Set when the operationId is duplicated and cannot be resolved. */
  ambiguous?: { paths: string[] };
  parameters: { name: string; in: string; required: boolean; type?: string; description?: string }[];
  requestBody?: { required: boolean; properties: Record<string, string>; requiredProperties: string[] };
}

export interface CompileOutput {
  manifest: Manifest;
  operations: OperationSummary[];
}

export class CompileError extends Error {
  constructor(readonly errors: string[]) {
    super(`Workflow build failed with ${errors.length} error(s):\n  ✘ ${errors.join("\n  ✘ ")}`);
    this.name = "CompileError";
  }
}

/** Tool names reserved by the server's own core and discovery tools. */
export const RESERVED_TOOL_NAMES = new Set([
  "whoami",
  "list_projects",
  "select_project",
  "search_operations",
  "describe_operation",
  "call_operation",
  "apply_monitoring_plan",
]);

const PROJECT_HEADER = "apimetrics-project-id";
const TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const ID = /^[A-Za-z0-9_-]+$/;
const INPUT_TYPES = new Set(["string", "number", "integer", "boolean", "array", "object"]);

const DOC_KEYS = new Set(["arazzo", "info", "sourceDescriptions", "workflows"]);
const WORKFLOW_KEYS = new Set([
  "workflowId",
  "summary",
  "description",
  "inputs",
  "steps",
  "outputs",
  "x-apicontext-transforms",
  "x-apicontext-derived-inputs",
  "x-apicontext-lineage",
  "x-apicontext-summary",
  "x-apicontext-limits",
  "x-apicontext-project-scoped",
]);
const STEP_KEYS = new Set([
  "stepId",
  "description",
  "operationId",
  "parameters",
  "requestBody",
  "successCriteria",
  "onSuccess",
  "onFailure",
  "outputs",
  "x-apicontext-pagination",
]);
const PAGINATION_KEYS = new Set(["itemsPointer", "nextCursorPointer", "morePointer", "cursorParameter", "maxPages", "maxItems", "allowTruncation"]);

/** JSON Schema keywords allowed in workflow inputs, by type. */
const SCHEMA_COMMON = ["type", "description", "title", "default"];
const SCHEMA_BY_TYPE: Record<string, string[]> = {
  string: ["enum", "pattern", "format", "minLength", "maxLength"],
  number: ["enum", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"],
  integer: ["enum", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"],
  boolean: [],
  array: ["items", "minItems", "maxItems", "uniqueItems"],
  object: ["properties", "required", "additionalProperties"],
};
const ACTION_KEYS = new Set(["name", "type", "stepId", "retryAfter", "retryLimit", "criteria"]);

interface OpInfo {
  operationId: string;
  method: string;
  path: string;
  deprecated: boolean;
  params: { name: string; in: string; required: boolean }[];
  bodyRequired: boolean;
  hasBody: boolean;
  /** Raw OpenAPI operation + path-level parameters, for the discovery index. */
  raw: any;
  pathParams: any[];
}

/** operationId → candidates. Duplicates resolve to the sole non-deprecated one. */
class OperationIndex {
  constructor(readonly all: Map<string, OpInfo[]>) {}

  resolve(id: string): { op: OpInfo } | { ambiguous: OpInfo[] } | undefined {
    const candidates = this.all.get(id);
    if (!candidates?.length) return undefined;
    if (candidates.length === 1) return { op: candidates[0] };
    const current = candidates.filter((c) => !c.deprecated);
    return current.length === 1 ? { op: current[0] } : { ambiguous: candidates };
  }

  get(id: string): OpInfo | undefined {
    const r = this.resolve(id);
    return r && "op" in r ? r.op : undefined;
  }
}

function describeAmbiguity(candidates: OpInfo[]): string {
  return candidates.map((c) => `${c.method} ${c.path}${c.deprecated ? " (deprecated)" : ""}`).join(", ");
}

/** Where an expression appears — decides whether $response/$statusCode/$derived/$steps are allowed. */
type ExprContext = "request" | "response" | "workflow" | "derivation";

export function compile(input: CompileInput): CompileOutput {
  const errors: string[] = [];
  const spec = JSON.parse(input.specText);
  const ops = indexOperations(spec);
  const allowlist = new Set(input.readOnlyAllowlist);

  for (const id of allowlist) {
    const r = ops.resolve(id);
    const op = r && "op" in r ? r.op : undefined;
    if (!r) errors.push(`read-only allowlist: operationId "${id}" is not in the OpenAPI spec`);
    else if (!op) errors.push(`read-only allowlist: operationId "${id}" is ambiguous (${describeAmbiguity((r as { ambiguous: OpInfo[] }).ambiguous)})`);
    else if (op.method === "GET") errors.push(`read-only allowlist: "${id}" is a GET and does not need listing`);
  }

  const workflows: ManifestWorkflow[] = [];
  const seenIds = new Map<string, string>();

  for (const { file, text } of input.documents) {
    let doc: any;
    try {
      doc = parseYaml(text);
    } catch (e) {
      errors.push(`${file}: YAML parse error — ${(e as Error).message}`);
      continue;
    }
    const docErrors = validateDocument(file, doc);
    errors.push(...docErrors);
    if (docErrors.length) continue;

    const hash = sha(text);
    for (const wf of doc.workflows) {
      const compiled = compileWorkflow(file, wf, `${doc.info.version}+${hash}`, ops, allowlist, errors);
      if (!compiled) continue;
      const prior = seenIds.get(compiled.workflowId);
      if (prior) {
        errors.push(`${file} › ${compiled.workflowId}: workflowId already defined in ${prior}`);
        continue;
      }
      seenIds.set(compiled.workflowId, file);
      workflows.push(compiled);
    }
  }

  if (errors.length) throw new CompileError(errors);

  workflows.sort((a, b) => a.workflowId.localeCompare(b.workflowId));
  return {
    manifest: { specVersion: `${spec.info?.version ?? "unknown"}+${sha(input.specText)}`, workflows },
    operations: summariseOperations(spec, ops, allowlist),
  };
}

// ── Document level ──────────────────────────────────────────────────────────

function validateDocument(file: string, doc: any): string[] {
  const errs: string[] = [];
  if (!doc || typeof doc !== "object") return [`${file}: not a YAML mapping`];
  for (const k of Object.keys(doc)) {
    if (!DOC_KEYS.has(k)) errs.push(`${file}: unsupported top-level field "${k}"`);
  }
  if (typeof doc.arazzo !== "string" || !doc.arazzo.startsWith("1.0.")) {
    errs.push(`${file}: "arazzo" must be a 1.0.x version string`);
  }
  if (!doc.info?.title || !doc.info?.version) errs.push(`${file}: info.title and info.version are required`);
  const sources = doc.sourceDescriptions;
  if (!Array.isArray(sources) || sources.length !== 1) {
    errs.push(`${file}: exactly one sourceDescription is supported`);
  } else if ((sources[0].type ?? "openapi") !== "openapi") {
    errs.push(`${file}: sourceDescription must be of type openapi`);
  }
  if (!Array.isArray(doc.workflows) || doc.workflows.length === 0) {
    errs.push(`${file}: at least one workflow is required`);
  }
  return errs;
}

// ── Workflow level ──────────────────────────────────────────────────────────

function compileWorkflow(
  file: string,
  wf: any,
  workflowVersion: string,
  ops: OperationIndex,
  allowlist: Set<string>,
  errors: string[],
): ManifestWorkflow | undefined {
  const wfId: string = wf?.workflowId ?? "<unnamed>";
  const at = (stepId?: string) => (stepId ? `${file} › ${wfId} › ${stepId}` : `${file} › ${wfId}`);
  const before = errors.length;

  for (const k of Object.keys(wf ?? {})) {
    if (!WORKFLOW_KEYS.has(k)) errors.push(`${at()}: unsupported workflow field "${k}"`);
  }
  if (!TOOL_NAME.test(wfId)) errors.push(`${at()}: workflowId must match ${TOOL_NAME} to be a valid MCP tool name`);
  if (RESERVED_TOOL_NAMES.has(wfId)) errors.push(`${at()}: workflowId "${wfId}" is reserved by a built-in tool`);
  if (!wf?.summary) errors.push(`${at()}: summary is required (it becomes the tool title)`);

  const inputs = validateInputs(wf?.inputs, at(), errors);
  const inputNames = new Set(Object.keys(inputs.properties ?? {}));

  const rawSteps: any[] = Array.isArray(wf?.steps) ? wf.steps : [];
  if (rawSteps.length === 0) errors.push(`${at()}: at least one step is required`);

  // First pass: step ids and declared outputs, so references can be checked.
  const stepOrder: string[] = [];
  const stepOutputs = new Map<string, Set<string>>();
  for (const s of rawSteps) {
    if (!s?.stepId || !ID.test(s.stepId)) {
      errors.push(`${at()}: every step needs a stepId matching ${ID}`);
      continue;
    }
    if (stepOutputs.has(s.stepId)) errors.push(`${at(s.stepId)}: duplicate stepId`);
    stepOrder.push(s.stepId);
    stepOutputs.set(s.stepId, new Set(Object.keys(s.outputs ?? {})));
  }

  const derivedRaw: Record<string, any> = wf?.["x-apicontext-derived-inputs"] ?? {};
  const derivedKeys = new Set(Object.keys(derivedRaw));
  const checkExprs = (value: unknown, ctx: ExprContext, where: string, stepIndex?: number) => {
    for (const raw of collectExpressions(value)) {
      checkExpression(raw, ctx, where, { inputNames, derivedKeys, stepOrder, stepOutputs, stepIndex }, errors);
    }
  };

  // Derived inputs (allowlisted registry; args may reference inputs only).
  const derived: Record<string, TransformRef> = {};
  for (const [key, ref] of Object.entries<any>(derivedRaw)) {
    const where = `${at()}: x-apicontext-derived-inputs.${key}`;
    if (!ID.test(key)) errors.push(`${where}: key must match ${ID}`);
    const derivation = DERIVATIONS.get(ref?.name);
    if (!derivation) {
      errors.push(`${where}: unknown derivation "${ref?.name}" (allowed: ${[...DERIVATIONS.keys()].join(", ")})`);
      continue;
    }
    const args = ref.args ?? {};
    const allowedArgs = [...derivation.requiredArgs, ...(derivation.optionalArgs ?? [])];
    for (const a of derivation.requiredArgs) if (!(a in args)) errors.push(`${where}: missing argument "${a}"`);
    for (const a of Object.keys(args)) if (!allowedArgs.includes(a)) errors.push(`${where}: unknown argument "${a}"`);
    for (const raw of collectExpressions(args)) {
      checkExpression(raw, "derivation", where, { inputNames, derivedKeys: new Set(), stepOrder, stepOutputs }, errors);
    }
    derived[key] = { name: ref.name, args };
  }

  const steps: ManifestStep[] = [];
  rawSteps.forEach((s, index) => {
    const step = compileStep(s, index, at, ops, stepOrder, checkExprs, errors);
    if (step) steps.push(step);
  });

  // Workflow outputs.
  const outputs = stringMap(wf?.outputs, `${at()}: outputs`, errors);
  for (const [name, expr] of Object.entries(outputs)) {
    if (!ID.test(name)) errors.push(`${at()}: output name "${name}" must match ${ID}`);
    checkExprs(expr, "workflow", `${at()}: outputs.${name}`);
  }

  // Transforms (allowlisted registry only).
  const transforms: Record<string, TransformRef> = {};
  for (const [key, ref] of Object.entries<any>(wf?.["x-apicontext-transforms"] ?? {})) {
    const where = `${at()}: x-apicontext-transforms.${key}`;
    const transform = TRANSFORMS.get(ref?.name);
    if (!transform) {
      errors.push(`${where}: unknown transform "${ref?.name}" (allowed: ${[...TRANSFORMS.keys()].join(", ")})`);
      continue;
    }
    if (key in outputs) errors.push(`${where}: key collides with a workflow output`);
    const args = ref.args ?? {};
    const allowedArgs = [...transform.requiredArgs, ...(transform.optionalArgs ?? [])];
    for (const a of transform.requiredArgs) if (!(a in args)) errors.push(`${where}: missing argument "${a}"`);
    for (const a of Object.keys(args)) {
      if (!allowedArgs.includes(a)) errors.push(`${where}: unknown argument "${a}"`);
    }
    checkExprs(args, "workflow", where);
    transforms[key] = { name: ref.name, args };
  }

  const lineage = stringMap(wf?.["x-apicontext-lineage"], `${at()}: x-apicontext-lineage`, errors);
  for (const [name, expr] of Object.entries(lineage)) checkExprs(expr, "workflow", `${at()}: x-apicontext-lineage.${name}`);

  const summaryTemplate = wf?.["x-apicontext-summary"];
  if (summaryTemplate !== undefined) {
    if (typeof summaryTemplate !== "string") errors.push(`${at()}: x-apicontext-summary must be a string`);
    else checkExprs(summaryTemplate, "workflow", `${at()}: x-apicontext-summary`);
  }

  const projectScoped = wf?.["x-apicontext-project-scoped"] ?? true;
  if (typeof projectScoped !== "boolean") errors.push(`${at()}: x-apicontext-project-scoped must be a boolean`);

  const limits = compileLimits(wf?.["x-apicontext-limits"], at(), errors);

  if (errors.length > before) return undefined;

  const readOnly = steps.every((s) => s.method === "GET" || allowlist.has(s.operationId));
  return {
    workflowId: wfId,
    title: wf.summary,
    description: wf.description ?? wf.summary,
    source: file,
    workflowVersion,
    inputs,
    optionalInputs: Object.entries(inputs.properties ?? {})
      .filter(([name, p]) => !(inputs.required ?? []).includes(name) && p.default === undefined)
      .map(([name]) => name)
      .sort(),
    derived,
    steps,
    outputs,
    transforms,
    lineage,
    summaryTemplate,
    annotations: {
      readOnlyHint: readOnly,
      destructiveHint: !readOnly,
      idempotentHint: readOnly,
      openWorldHint: true,
    },
    projectScoped,
    limits,
  };
}

function validateInputs(raw: any, where: string, errors: string[]): JsonSchemaObject {
  if (raw === undefined) return { type: "object", properties: {} };
  if (containsRef(raw)) errors.push(`${where}: inputs may not use $ref (components are not supported)`);
  if (raw?.type !== "object") {
    errors.push(`${where}: inputs must be a JSON Schema with type: object`);
    return { type: "object", properties: {} };
  }
  validateSchema(raw, "inputs", where, errors, 0);
  return raw as JsonSchemaObject;
}

/** Recursively check an input schema against the supported keyword subset. */
function validateSchema(node: any, path: string, where: string, errors: string[], depth: number): void {
  const at = `${where}: ${path}`;
  if (depth > 8) {
    errors.push(`${at}: schema nesting is deeper than 8 levels`);
    return;
  }
  if (!node || typeof node !== "object" || Array.isArray(node)) {
    errors.push(`${at}: must be a schema object`);
    return;
  }
  if (!INPUT_TYPES.has(node.type)) {
    errors.push(`${at}: needs a single type of ${[...INPUT_TYPES].join("|")}`);
    return;
  }
  const allowed = new Set([...SCHEMA_COMMON, ...SCHEMA_BY_TYPE[node.type]]);
  for (const k of Object.keys(node)) {
    if (!allowed.has(k)) errors.push(`${at}: unsupported schema keyword "${k}" for type ${node.type}`);
  }
  const isInt = (v: unknown) => Number.isInteger(v) && (v as number) >= 0;
  const isNum = (v: unknown) => typeof v === "number" && Number.isFinite(v);
  if (node.enum !== undefined && (!Array.isArray(node.enum) || node.enum.length === 0)) errors.push(`${at}: enum must be a non-empty array`);
  if (node.pattern !== undefined) {
    try {
      new RegExp(node.pattern);
    } catch {
      errors.push(`${at}: pattern is not a valid regular expression`);
    }
  }
  for (const k of ["minLength", "maxLength", "minItems", "maxItems"]) {
    if (node[k] !== undefined && !isInt(node[k])) errors.push(`${at}: ${k} must be a non-negative integer`);
  }
  for (const k of ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"]) {
    if (node[k] !== undefined && !isNum(node[k])) errors.push(`${at}: ${k} must be a number`);
  }
  for (const k of ["uniqueItems", "additionalProperties"]) {
    if (node[k] !== undefined && typeof node[k] !== "boolean") errors.push(`${at}: ${k} must be a boolean`);
  }
  if (node.type === "object") {
    const props = node.properties ?? {};
    for (const [name, child] of Object.entries(props)) {
      if (!ID.test(name)) errors.push(`${at}: property name "${name}" must match ${ID}`);
      validateSchema(child, `${path}.${name}`, where, errors, depth + 1);
    }
    for (const r of node.required ?? []) {
      if (!(r in props)) errors.push(`${at}: required property "${r}" is not declared in properties`);
    }
  }
  if (node.type === "array") {
    if (node.items === undefined) errors.push(`${at}: arrays must declare items`);
    else validateSchema(node.items, `${path}[]`, where, errors, depth + 1);
  }
}

function compileLimits(raw: any, where: string, errors: string[]): Limits {
  const limits = { ...DEFAULT_LIMITS };
  for (const [k, v] of Object.entries(raw ?? {})) {
    if (!LIMIT_KEYS.includes(k as keyof Limits)) {
      errors.push(`${where}: unknown x-apicontext-limits key "${k}"`);
      continue;
    }
    const key = k as keyof Limits;
    if (typeof v !== "number" || v <= 0 || !Number.isFinite(v)) {
      errors.push(`${where}: x-apicontext-limits.${k} must be a positive number`);
    } else if (v > MAX_LIMITS[key]) {
      errors.push(`${where}: x-apicontext-limits.${k} = ${v} exceeds the ceiling of ${MAX_LIMITS[key]}`);
    } else {
      limits[key] = v;
    }
  }
  return limits;
}

// ── Step level ──────────────────────────────────────────────────────────────

function compileStep(
  s: any,
  index: number,
  at: (stepId?: string) => string,
  ops: OperationIndex,
  stepOrder: string[],
  checkExprs: (value: unknown, ctx: ExprContext, where: string, stepIndex?: number) => void,
  errors: string[],
): ManifestStep | undefined {
  if (!s?.stepId) return undefined;
  const where = at(s.stepId);
  const before = errors.length;

  for (const k of Object.keys(s)) {
    if (k === "operationPath" || k === "workflowId") {
      errors.push(`${where}: "${k}" steps are not supported; reference an operationId`);
    } else if (!STEP_KEYS.has(k)) {
      errors.push(`${where}: unsupported step field "${k}"`);
    }
  }
  if (!s.operationId) {
    errors.push(`${where}: operationId is required`);
    return undefined;
  }
  const resolution = ops.resolve(s.operationId);
  if (!resolution) {
    errors.push(`${where}: operationId "${s.operationId}" is not in the pinned OpenAPI spec`);
    return undefined;
  }
  if ("ambiguous" in resolution) {
    errors.push(`${where}: operationId "${s.operationId}" is ambiguous (${describeAmbiguity(resolution.ambiguous)})`);
    return undefined;
  }
  const op = resolution.op;

  // Parameters.
  const parameters: ManifestParameter[] = [];
  const bound = new Set<string>();
  for (const p of Array.isArray(s.parameters) ? s.parameters : []) {
    if (p?.reference) {
      errors.push(`${where}: parameter references ($components) are not supported`);
      continue;
    }
    if (!p?.name || !("value" in p)) {
      errors.push(`${where}: each parameter needs a name and a value`);
      continue;
    }
    if (p.name.toLowerCase() === PROJECT_HEADER) {
      errors.push(`${where}: "${p.name}" is set by the session (select_project); do not bind it in a workflow`);
      continue;
    }
    const declared = op.params.find((d) => d.name === p.name && (!p.in || d.in === p.in));
    if (!declared) {
      errors.push(`${where}: parameter "${p.name}"${p.in ? ` (in: ${p.in})` : ""} is not declared on ${s.operationId}`);
      continue;
    }
    if (!["path", "query", "header"].includes(declared.in)) {
      errors.push(`${where}: parameter "${p.name}" is in "${declared.in}", which is not supported`);
      continue;
    }
    checkExprs(p.value, "request", `${where}: parameter ${p.name}`, index);
    bound.add(`${declared.in}:${p.name}`);
    parameters.push({ name: p.name, in: declared.in as ManifestParameter["in"], value: p.value });
  }
  for (const d of op.params) {
    if (d.required && d.name.toLowerCase() !== PROJECT_HEADER && d.in !== "cookie" && !bound.has(`${d.in}:${d.name}`)) {
      errors.push(`${where}: required ${d.in} parameter "${d.name}" of ${s.operationId} is not bound`);
    }
  }

  // Request body.
  let requestBody: ManifestStep["requestBody"];
  if (s.requestBody !== undefined) {
    if (!op.hasBody) errors.push(`${where}: ${s.operationId} does not accept a request body`);
    for (const k of Object.keys(s.requestBody ?? {})) {
      if (k !== "contentType" && k !== "payload") errors.push(`${where}: requestBody.${k} is not supported`);
    }
    if (s.requestBody?.contentType && s.requestBody.contentType !== "application/json") {
      errors.push(`${where}: only application/json request bodies are supported`);
    }
    if (!("payload" in (s.requestBody ?? {}))) errors.push(`${where}: requestBody.payload is required`);
    checkExprs(s.requestBody?.payload, "request", `${where}: requestBody`, index);
    requestBody = { payload: s.requestBody?.payload };
  } else if (op.bodyRequired) {
    errors.push(`${where}: ${s.operationId} requires a request body`);
  }

  const pagination = compilePagination(s["x-apicontext-pagination"], op, bound, where, errors);

  // Criteria, actions, outputs.
  const successCriteria = (s.successCriteria ?? []).map((c: any) => compileCriterion(c, where, checkExprs, index, errors));
  const onSuccess = (s.onSuccess ?? []).map((a: any) => compileAction(a, ["end", "goto"], where, stepOrder, checkExprs, index, errors));
  const onFailure = (s.onFailure ?? []).map((a: any) =>
    compileAction(a, ["end", "goto", "retry"], where, stepOrder, checkExprs, index, errors),
  );
  const outputs = stringMap(s.outputs, `${where}: outputs`, errors);
  for (const [name, expr] of Object.entries(outputs)) {
    if (!ID.test(name)) errors.push(`${where}: output name "${name}" must match ${ID}`);
    checkExprs(expr, "response", `${where}: outputs.${name}`, index);
  }

  if (errors.length > before) return undefined;
  return {
    stepId: s.stepId,
    operationId: s.operationId,
    method: op.method,
    pathTemplate: op.path,
    parameters,
    requestBody,
    successCriteria,
    onSuccess,
    onFailure,
    outputs,
    ...(pagination ? { pagination } : {}),
  };
}

function compilePagination(
  raw: any,
  op: OpInfo,
  bound: Set<string>,
  where: string,
  errors: string[],
): PaginationSpec | undefined {
  if (raw === undefined) return undefined;
  const at = `${where}: x-apicontext-pagination`;
  const before = errors.length;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    errors.push(`${at} must be a mapping`);
    return undefined;
  }
  if (op.method !== "GET") errors.push(`${at} is only allowed on GET operations (${op.operationId} is ${op.method})`);
  for (const k of Object.keys(raw)) if (!PAGINATION_KEYS.has(k)) errors.push(`${at}: unsupported key "${k}"`);
  for (const k of ["itemsPointer", "nextCursorPointer", "morePointer"]) {
    if (raw[k] === undefined && k === "morePointer") continue;
    if (typeof raw[k] !== "string" || !raw[k].startsWith("/")) errors.push(`${at}: ${k} must be a JSON pointer starting with "/"`);
  }
  if (typeof raw.cursorParameter !== "string") {
    errors.push(`${at}: cursorParameter is required`);
  } else {
    if (!op.params.some((p) => p.in === "query" && p.name === raw.cursorParameter)) {
      errors.push(`${at}: ${op.operationId} has no query parameter "${raw.cursorParameter}"`);
    }
    if (bound.has(`query:${raw.cursorParameter}`)) errors.push(`${at}: the step must not bind "${raw.cursorParameter}" itself`);
  }
  if (!(Number.isInteger(raw.maxPages) && raw.maxPages >= 1 && raw.maxPages <= MAX_PAGES)) {
    errors.push(`${at}: maxPages must be an integer from 1 to ${MAX_PAGES}`);
  }
  if (!(Number.isInteger(raw.maxItems) && raw.maxItems >= 1 && raw.maxItems <= MAX_PAGINATED_ITEMS)) {
    errors.push(`${at}: maxItems must be an integer from 1 to ${MAX_PAGINATED_ITEMS}`);
  }
  if (raw.allowTruncation !== undefined && typeof raw.allowTruncation !== "boolean") {
    errors.push(`${at}: allowTruncation must be a boolean`);
  }
  if (errors.length > before) return undefined;
  return {
    itemsPointer: raw.itemsPointer,
    nextCursorPointer: raw.nextCursorPointer,
    ...(raw.morePointer ? { morePointer: raw.morePointer } : {}),
    cursorParameter: raw.cursorParameter,
    maxPages: raw.maxPages,
    maxItems: raw.maxItems,
    ...(raw.allowTruncation === true ? { allowTruncation: true } : {}),
  };
}

function compileCriterion(
  c: any,
  where: string,
  checkExprs: (value: unknown, ctx: ExprContext, where: string, stepIndex?: number) => void,
  stepIndex: number,
  errors: string[],
): { condition: string } {
  if (typeof c === "string") c = { condition: c };
  if (c?.type && c.type !== "simple") errors.push(`${where}: "${c.type}" criteria are not supported (simple only)`);
  if (c?.context) errors.push(`${where}: criterion "context" is not supported`);
  if (typeof c?.condition !== "string") {
    errors.push(`${where}: each criterion needs a condition string`);
    return { condition: "" };
  }
  try {
    const parsed = parseCondition(c.condition);
    checkExprs(parsed.left, "response", `${where}: condition "${c.condition}"`, stepIndex);
  } catch (e) {
    errors.push(`${where}: ${(e as Error).message}`);
  }
  return { condition: c.condition };
}

function compileAction(
  a: any,
  allowed: ManifestAction["type"][],
  where: string,
  stepOrder: string[],
  checkExprs: (value: unknown, ctx: ExprContext, where: string, stepIndex?: number) => void,
  stepIndex: number,
  errors: string[],
): ManifestAction {
  for (const k of Object.keys(a ?? {})) {
    if (k === "workflowId") errors.push(`${where}: actions targeting another workflow are not supported`);
    else if (!ACTION_KEYS.has(k)) errors.push(`${where}: unsupported action field "${k}"`);
  }
  if (!allowed.includes(a?.type)) {
    errors.push(`${where}: action type "${a?.type}" is not allowed here (allowed: ${allowed.join(", ")})`);
  }
  if (a?.type === "goto" && !a.stepId) errors.push(`${where}: goto requires a stepId`);
  if (a?.stepId && !stepOrder.includes(a.stepId)) errors.push(`${where}: action targets unknown step "${a.stepId}"`);
  if (a?.retryAfter !== undefined && !(typeof a.retryAfter === "number" && a.retryAfter >= 0)) {
    errors.push(`${where}: retryAfter must be a non-negative number of seconds`);
  }
  if (
    a?.retryLimit !== undefined &&
    !(Number.isInteger(a.retryLimit) && a.retryLimit >= 1 && a.retryLimit <= MAX_LIMITS.maxRetriesPerStep)
  ) {
    errors.push(`${where}: retryLimit must be an integer from 1 to ${MAX_LIMITS.maxRetriesPerStep}`);
  }
  const criteria = (a?.criteria ?? []).map((c: any) => compileCriterion(c, where, checkExprs, stepIndex, errors));
  return {
    type: a?.type,
    ...(a?.stepId ? { stepId: a.stepId } : {}),
    ...(a?.retryAfter !== undefined ? { retryAfter: a.retryAfter } : {}),
    ...(a?.retryLimit !== undefined ? { retryLimit: a.retryLimit } : {}),
    ...(criteria.length ? { criteria } : {}),
  };
}

// ── Expression checks ───────────────────────────────────────────────────────

function checkExpression(
  raw: string,
  ctx: ExprContext,
  where: string,
  scope: {
    inputNames: Set<string>;
    derivedKeys: Set<string>;
    stepOrder: string[];
    stepOutputs: Map<string, Set<string>>;
    stepIndex?: number;
  },
  errors: string[],
): void {
  let e;
  try {
    e = parseExpression(raw);
  } catch (err) {
    errors.push(`${where}: ${err instanceof ExpressionSyntaxError ? err.message : String(err)}`);
    return;
  }
  if ((e.root === "statusCode" || e.root === "responseBody") && ctx !== "response") {
    errors.push(`${where}: "${raw}" may only be used in success criteria and step outputs`);
  }
  if (ctx === "derivation" && e.root !== "inputs") {
    errors.push(`${where}: "${raw}" — derived-input arguments may only reference $inputs`);
  }
  if (e.root === "derived" && !scope.derivedKeys.has(e.derivedKey!)) {
    errors.push(`${where}: "${raw}" references undeclared derived input "${e.derivedKey}"`);
  }
  if (e.root === "inputs" && e.inputName !== undefined && !scope.inputNames.has(e.inputName)) {
    errors.push(`${where}: "${raw}" references undeclared input "${e.inputName}"`);
  }
  if (e.root === "steps") {
    const idx = scope.stepOrder.indexOf(e.stepId!);
    if (idx === -1) {
      errors.push(`${where}: "${raw}" references unknown step "${e.stepId}"`);
    } else if (!scope.stepOutputs.get(e.stepId!)?.has(e.outputName!)) {
      errors.push(`${where}: "${raw}" references output "${e.outputName}" that step "${e.stepId}" does not declare`);
    } else if (scope.stepIndex !== undefined && idx >= scope.stepIndex) {
      errors.push(`${where}: "${raw}" references step "${e.stepId}", which does not run before this step`);
    }
  }
}

// ── OpenAPI helpers ─────────────────────────────────────────────────────────

/** The HTTP methods an operation may use; spec-compat.ts walks the spec with the same list. */
export const METHODS = ["get", "post", "put", "patch", "delete"];

function indexOperations(spec: any): OperationIndex {
  const map = new Map<string, OpInfo[]>();
  for (const [path, item] of Object.entries<any>(spec.paths ?? {})) {
    for (const m of METHODS) {
      const op = item[m];
      if (!op?.operationId) continue;
      const pathParams = item.parameters ?? [];
      const params = [...pathParams, ...(op.parameters ?? [])]
        .map((p: any) => deref(spec, p))
        .map((p: any) => ({ name: p.name, in: p.in, required: Boolean(p.required) || p.in === "path" }));
      const info: OpInfo = {
        operationId: op.operationId,
        method: m.toUpperCase(),
        path,
        deprecated: Boolean(op.deprecated),
        params,
        hasBody: Boolean(op.requestBody),
        bodyRequired: Boolean(deref(spec, op.requestBody)?.required),
        raw: op,
        pathParams,
      };
      map.set(op.operationId, [...(map.get(op.operationId) ?? []), info]);
    }
  }
  return new OperationIndex(map);
}

function summariseOperations(spec: any, ops: OperationIndex, allowlist: Set<string>): OperationSummary[] {
  const out: OperationSummary[] = [];
  for (const id of ops.all.keys()) {
    const r = ops.resolve(id)!;
    const info = "op" in r ? r.op : r.ambiguous.find((c) => !c.deprecated) ?? r.ambiguous[0];
    const op = info.raw;
    if (op["x-cli-hidden"] || op["x-cli-ignore"]) continue;
    const params = [...info.pathParams, ...(op.parameters ?? [])]
      .map((p: any) => deref(spec, p))
      .filter((p: any) => p.in !== "cookie" && p.name?.toLowerCase() !== PROJECT_HEADER)
      .map((p: any) => ({
        name: p.name,
        in: p.in,
        required: Boolean(p.required) || p.in === "path",
        type: typeName(spec, p.schema),
        description: truncate(p.description, 160),
      }));
    const bodySchema = deref(spec, deref(spec, op.requestBody)?.content?.["application/json"]?.schema);
    out.push({
      operationId: id,
      method: info.method,
      path: info.path,
      summary: op.summary,
      description: truncate(op.description, 300),
      tags: op.tags ?? [],
      readOnly: "op" in r && (info.method === "GET" || allowlist.has(id)),
      ...("ambiguous" in r ? { ambiguous: { paths: r.ambiguous.map((c) => `${c.method} ${c.path}`) } } : {}),
      parameters: params,
      ...(bodySchema
        ? {
            requestBody: {
              required: Boolean(deref(spec, op.requestBody)?.required),
              properties: Object.fromEntries(
                Object.entries<any>(bodySchema.properties ?? {}).map(([k, v]) => [k, typeName(spec, v) ?? "unknown"]),
              ),
              requiredProperties: bodySchema.required ?? [],
            },
          }
        : {}),
    });
  }
  return out.sort((a, b) => a.operationId.localeCompare(b.operationId));
}

function deref(spec: any, node: any, depth = 0): any {
  if (!node || depth > 10 || typeof node.$ref !== "string") return node;
  const target = node.$ref
    .replace(/^#\//, "")
    .split("/")
    .reduce((acc: any, key: string) => acc?.[key], spec);
  return deref(spec, target, depth + 1);
}

function typeName(spec: any, schema: any): string | undefined {
  const s = deref(spec, schema);
  if (!s) return undefined;
  if (s.anyOf) {
    const nonNull = s.anyOf.map((x: any) => deref(spec, x)).filter((x: any) => x?.type !== "null");
    return nonNull.length === 1 ? typeName(spec, nonNull[0]) : "union";
  }
  if (s.type === "array") return `${typeName(spec, s.items) ?? "unknown"}[]`;
  if (s.enum) return `enum(${s.enum.slice(0, 8).join("|")})`;
  return s.format ? `${s.type}(${s.format})` : s.type;
}

// ── Small utilities ─────────────────────────────────────────────────────────

function stringMap(raw: any, where: string, errors: string[]): Record<string, string> {
  if (raw === undefined) return {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    errors.push(`${where} must be a mapping of name → expression`);
    return {};
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v !== "string") errors.push(`${where}.${k} must be an expression string`);
    else out[k] = v;
  }
  return out;
}

function containsRef(v: unknown): boolean {
  if (Array.isArray(v)) return v.some(containsRef);
  if (v && typeof v === "object") return "$ref" in v || Object.values(v).some(containsRef);
  return false;
}

function truncate(s: string | undefined, n: number): string | undefined {
  if (!s) return undefined;
  const t = s.trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
}

function sha(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 12);
}
