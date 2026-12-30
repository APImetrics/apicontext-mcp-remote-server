/**
 * Types for the Arazzo execution layer.
 *
 * This layer knows nothing about OAuth, MCP or sessions. It consumes a
 * compiled manifest (produced at build time) and talks to the API only through
 * the OperationInvoker interface, which the transport layer implements.
 */

// ── Boundary to the transport layer ─────────────────────────────────────────

export interface OperationRequest {
  operationId: string;
  method: string;
  /** Path with parameters already substituted, e.g. /api/3/monitors/abc */
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  body?: unknown;
  /** Effective project; the transport sends it as Apimetrics-Project-Id. */
  projectId?: string;
  /** Aborts the request on step/workflow timeout. */
  signal: AbortSignal;
  /** Responses larger than this fail with RESPONSE_TOO_LARGE. */
  maxResponseBytes: number;
}

export interface OperationResponse {
  status: number;
  body: unknown;
}

export interface OperationInvoker {
  invoke(req: OperationRequest): Promise<OperationResponse>;
}

export interface Logger {
  log(event: Record<string, unknown>): void;
}

export interface ExecutionContext {
  executionId: string;
  /** Project resolved by the session layer; undefined if none selected. */
  projectId?: string;
  /** Its name, and the web app's origin: what result transforms need to link to a Result. */
  projectName?: string;
  webAppUrl?: string;
  now: () => Date;
  logger: Logger;
}

// ── Compiled manifest (src/generated/manifest.json) ─────────────────────────

export interface Limits {
  stepTimeoutMs: number;
  /** Total HTTP requests per run, including retries and pagination pages. */
  maxRequests: number;
  workflowTimeoutMs: number;
  maxSteps: number;
  maxRetriesPerStep: number;
  maxTotalRetries: number;
  maxResponseBytes: number;
}

export interface ManifestParameter {
  name: string;
  in: "path" | "query" | "header";
  /** Runtime expression, {$expr} template, or literal. */
  value: unknown;
}

export interface ManifestCriterion {
  condition: string;
}

export interface ManifestAction {
  type: "end" | "goto" | "retry";
  stepId?: string;
  retryAfter?: number; // seconds
  retryLimit?: number;
  criteria?: ManifestCriterion[];
}

/** Bounded cursor pagination for a GET step (x-apicontext-pagination). */
export interface PaginationSpec {
  itemsPointer: string;
  nextCursorPointer: string;
  /** Optional boolean "more pages" flag; pagination stops when it is false. */
  morePointer?: string;
  cursorParameter: string;
  maxPages: number;
  maxItems: number;
  allowTruncation?: boolean;
}

export interface ManifestStep {
  stepId: string;
  operationId: string;
  method: string;
  pathTemplate: string;
  parameters: ManifestParameter[];
  requestBody?: { payload: unknown };
  /** Empty → default acceptance of 2xx. */
  successCriteria: ManifestCriterion[];
  onSuccess: ManifestAction[];
  onFailure: ManifestAction[];
  /** Declared outputs: name → runtime expression. */
  outputs: Record<string, string>;
  pagination?: PaginationSpec;
}

export interface TransformRef {
  name: string;
  /** Arg values may be runtime expressions. */
  args: Record<string, unknown>;
}

/** The JSON Schema subset workflows may use for inputs (validated at build). */
export interface JsonSchema {
  type?: "object" | "array" | "string" | "number" | "integer" | "boolean";
  description?: string;
  title?: string;
  default?: unknown;
  enum?: unknown[];
  pattern?: string;
  format?: string;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  additionalProperties?: boolean;
  items?: JsonSchema;
  minItems?: number;
  maxItems?: number;
  uniqueItems?: boolean;
}

export interface JsonSchemaObject extends JsonSchema {
  type: "object";
}

export interface ToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

export interface ManifestWorkflow {
  workflowId: string;
  title: string;
  description: string;
  /** Source file, for diagnostics. */
  source: string;
  /** info.version + content hash of the Arazzo file. */
  workflowVersion: string;
  inputs: JsonSchemaObject;
  /** Top-level inputs that are optional with no default. A request parameter or
   *  body field bound to exactly `$inputs.<name>` is omitted when it is absent. */
  optionalInputs: string[];
  /** Allowlisted derivations run before steps; addressable as $derived.<key>. */
  derived: Record<string, TransformRef>;
  steps: ManifestStep[];
  /** Workflow outputs: name → runtime expression. Become envelope.data. */
  outputs: Record<string, string>;
  /** Allowlisted transforms: data key → transform. Also land in envelope.data. */
  transforms: Record<string, TransformRef>;
  /** Identifiers recorded in envelope.lineage.sourceIds: name → expression. */
  lineage: Record<string, string>;
  /** Optional {$expr} template for envelope.summary. */
  summaryTemplate?: string;
  annotations: ToolAnnotations;
  /** Whether the workflow requires a selected project. */
  projectScoped: boolean;
  limits: Limits;
}

export interface Manifest {
  /** OpenAPI info.version + content hash of the pinned snapshot. */
  specVersion: string;
  workflows: ManifestWorkflow[];
}

// ── Result envelope ─────────────────────────────────────────────────────────

export type ErrorCode =
  | "PROJECT_NOT_SELECTED"
  | "INVALID_INPUT"
  | "UNRESOLVED_EXPRESSION"
  | "STEP_FAILED"
  | "RETRY_LIMIT"
  | "STEP_LIMIT"
  | "TIMEOUT"
  | "RESPONSE_TOO_LARGE"
  | "TRANSFORM_FAILED"
  | "PAGINATION_FAILED"
  | "REQUEST_LIMIT"
  | "UPSTREAM_ERROR"
  | "INTERNAL_ERROR"
  // Manifest execution (src/apply)
  | "PLAN_FAILED"
  | "PLAN_HASH_MISMATCH"
  | "PLAN_BLOCKED"
  | "UPDATES_REQUIRE_OPT_IN"
  | "ACTION_FAILED"
  | "REF_UNRESOLVED"
  | "VERIFICATION_FAILED";

export interface EnvelopeWarning {
  code: string;
  message: string;
  stepId?: string;
}

export interface EnvelopeError {
  code: ErrorCode;
  message: string;
  stepId?: string;
  operationId?: string;
  httpStatus?: number;
  /** Redacted, truncated upstream body — for debugging, never credentials. */
  detail?: string;
}

export interface OperationLineage {
  stepId: string;
  operationId: string;
  status: number;
  attempt: number;
  /** Page number (1-based) for paginated steps. */
  page?: number;
  /** True for requests that create or change resources. */
  mutation?: boolean;
  /** Manifest action that issued the request (apply tool only). */
  actionId?: string;
}

export interface WorkflowEnvelope {
  status: "ok" | "partial" | "error";
  data: Record<string, unknown>;
  summary: string;
  warnings: EnvelopeWarning[];
  quality: {
    completeness: number;
    stepsSucceeded: number;
    stepsAttempted: number;
    retries: number;
  };
  lineage: {
    projectId: string | null;
    workflowId: string;
    workflowVersion: string;
    specVersion: string;
    executedAt: string;
    executionId: string;
    operations: OperationLineage[];
    sourceIds: Record<string, unknown>;
  };
  execution: {
    durationMs: number;
    stepsExecuted: number;
    timedOut: boolean;
  };
  /** Reserved for large results / files by reference. Unused in v1. */
  artifacts: unknown[];
  /** Present only when status is "error". */
  error?: EnvelopeError;
}
