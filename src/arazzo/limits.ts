import type { Limits } from "./types";

/** Defaults applied to every workflow unless overridden by x-apicontext-limits. */
export const DEFAULT_LIMITS: Limits = {
  stepTimeoutMs: 20_000,
  maxRequests: 100,
  workflowTimeoutMs: 60_000,
  maxSteps: 25,
  maxRetriesPerStep: 10,
  maxTotalRetries: 20,
  maxResponseBytes: 2 * 1024 * 1024,
};

/** Hard ceilings. The build rejects x-apicontext-limits values above these. */
export const MAX_LIMITS: Limits = {
  stepTimeoutMs: 30_000,
  maxRequests: 300,
  workflowTimeoutMs: 120_000,
  maxSteps: 50,
  maxRetriesPerStep: 30,
  maxTotalRetries: 60,
  maxResponseBytes: 5 * 1024 * 1024,
};

export const LIMIT_KEYS = Object.keys(DEFAULT_LIMITS) as (keyof Limits)[];

/** Ceilings for x-apicontext-pagination. */
export const MAX_PAGES = 50;
export const MAX_PAGINATED_ITEMS = 5000;
