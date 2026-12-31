/** Manifest-execution layer types (see executor.ts). */

export interface ApplyOptions {
  /** planHash the operator reviewed; the live re-plan must produce the same hash. */
  planHash: string;
  mode: "apply" | "dry_run";
  /** Compensate (delete creates / restore updates) if the run fails part-way. */
  rollbackOnFailure: boolean;
  /** `update` actions are skipped unless explicitly allowed. */
  applyUpdates: boolean;
}

export interface ApplyLimits {
  requestTimeoutMs: number;
  totalTimeoutMs: number;
  maxRequests: number;
  maxResponseBytes: number;
}

export const APPLY_LIMITS: ApplyLimits = {
  requestTimeoutMs: 20_000,
  totalTimeoutMs: 90_000,
  maxRequests: 200,
  maxResponseBytes: 2 * 1024 * 1024,
};

/** One executed request that changed or verified state. */
export interface JournalEntry {
  actionId: string;
  kind: "create" | "update" | "verify" | "compensate";
  operationId: string;
  method: string;
  path: string;
  status: number;
  /** Id of the resource created/updated/verified, when known. */
  resourceId?: string;
  durationMs: number;
  ok: boolean;
  /** Sanitized failure detail. */
  detail?: string;
}

export interface VerificationResult {
  actionId: string;
  resourceId?: string;
  ok: boolean;
  mismatches: { pointer: string; expected: unknown; actual: unknown }[];
}

export interface ApplyData {
  planHash: string;
  planStatus: string;
  mode: ApplyOptions["mode"];
  /** True when the re-plan was all `reuse`: nothing to do. */
  alreadyApplied: boolean;
  /** Ordered actions that were (or, in dry_run, would be) executed. */
  executionOrder: { actionId: string; disposition: string; operationId: string; resourceType: string; logicalKey: string }[];
  /** Actions with nothing to do; `resourceId` is the existing resource a `reuse` action matched. */
  skipped: { actionId: string; disposition: string; reason: string; resourceId?: string }[];
  journal: JournalEntry[];
  verification: VerificationResult[];
  compensation?: { attempted: boolean; entries: JournalEntry[]; complete: boolean };
  /** Resource ids created in this run, by actionId. */
  created: Record<string, string>;
}
