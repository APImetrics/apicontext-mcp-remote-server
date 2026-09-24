/** Contract types for the demo monitoring configuration plan (planVersion 1). */

export interface Journey {
  key: string;
  label: string;
  url: string;
}

export interface Market {
  key: string;
  name: string;
  region: string;
  journeys: Journey[];
}

export interface DesiredState {
  brand: string;
  markets: Market[];
  frequencies: { httpSeconds: number; browserSeconds: number; workflowSeconds: number };
  workflow: { enabled: boolean; stopOnFailure: boolean };
  consistency: { enabled: boolean; frequencySeconds: number; locationIds: string[]; workflowMarketKeys: string[] };
}

export type ResourceType = "http_monitor" | "browser_monitor" | "workflow" | "schedule";

/**
 * create/update/reuse/conflict/blocked describe resource actions; "verify" marks
 * the phase-5 read-back actions that confirm the applied state.
 */
export type Disposition = "create" | "update" | "reuse" | "conflict" | "blocked" | "verify";

/** Reference to a value in the response of an earlier create action. */
export interface ActionRef {
  $actionRef: string;
  pointer: string;
}

/** A resource id: an existing literal id, or a reference to a create action. */
export type IdRef = string | ActionRef;

export interface Verification {
  operationId: string;
  pathParameters: Record<string, IdRef>;
  /** JSON pointer (into the read-back response) → expected value. */
  expect: Record<string, unknown>;
}

export interface Rollback {
  kind: "delete" | "restore";
  operationId: string;
  pathParameters: Record<string, IdRef>;
  requestBody?: unknown;
  note: string;
}

export interface PlanAction {
  actionId: string;
  phase: 1 | 2 | 3 | 4 | 5;
  disposition: Disposition;
  resourceType: ResourceType;
  logicalKey: string;
  operationId: string | null;
  dependsOn: string[];
  pathParameters: Record<string, IdRef>;
  requestBody: unknown;
  before: unknown;
  verification: Verification | null;
  rollback: Rollback | null;
  reason: string;
  /** Schedules only: estimated monitor executions per day once applied. */
  estimatedExecutionsPerDay?: number;
}

export interface PlanIssue {
  code: string;
  message: string;
  logicalKey?: string;
  candidates?: string[];
}

export interface RollbackEntry {
  actionId: string;
  resourceType: ResourceType;
  logicalKey: string;
  kind: "delete" | "restore";
  operationId: string;
  pathParameters: Record<string, IdRef>;
}

export interface ConfigurationPlan {
  planVersion: "1";
  planHash: string;
  status: "ready" | "needs_review" | "blocked";
  summary: string;
  projectId: string;
  estimatedExecutionsPerDay: number;
  desiredState: DesiredState;
  inventoryFingerprint: string;
  actions: PlanAction[];
  conflicts: PlanIssue[];
  warnings: PlanIssue[];
  rollbackInventory: RollbackEntry[];
}
