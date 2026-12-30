/**
 * Allowlisted, deterministic transforms that workflows may reference through
 * `x-apicontext-transforms`. Transforms are plain TypeScript functions reviewed
 * like any other code — YAML can only name them and pass arguments, never
 * supply logic.
 */
import { inventorySummary } from "./inventorySummary";
import { buildRegionalEvidence, normalizePerformanceGroups } from "./performance";
import { planMonitoringConfiguration } from "./planner/planMonitoringConfiguration";
import { publicPlan } from "./planner/publicPlan";
import type { ConfigurationPlan } from "./planner/types";
import { summarizeRunOutcome } from "./runOutcome";
import { findResources } from "./findResources";
import { summarizeFailures } from "./failures";
import { summarizeResultDetail } from "./resultDetail";
import { TransformInputError } from "./errors";
import { publicAgents, publicMonitorIdentity, publicMonitorInventory } from "./inventoryExposure";
import type { ResultContext } from "./resultLink";

export { TransformInputError };

export interface Transform {
  name: string;
  description: string;
  /** Argument names the transform requires. Checked at build time. */
  requiredArgs: string[];
  /** Arguments that may be supplied. Checked at build time. */
  optionalArgs?: string[];
  /** Pure function of its (already-resolved) arguments and, for Result links, the run's context. Throw TransformInputError on bad input. */
  apply(args: Record<string, unknown>, ctx: ResultContext): unknown | Promise<unknown>;
  /**
   * Turns the result into what an MCP client may see. The executor applies it unless the server itself is the consumer,
   * so a result that carries credentials is redacted by default.
   */
  publish?(result: unknown): unknown;
}

const count: Transform = {
  name: "count",
  description: "Number of elements in an array.",
  requiredArgs: ["items"],
  apply({ items }) {
    if (!Array.isArray(items)) throw new TransformInputError("count: `items` must be an array");
    return items.length;
  },
};

const all: Transform[] = [
  count,
  {
    name: "publicMonitorIdentity",
    description: "Monitor identity without request configuration or credentials.",
    requiredArgs: ["monitor"],
    apply: (a) => publicMonitorIdentity(a),
  },
  {
    name: "publicAgents",
    description: "The project's agent list without agent network addresses.",
    requiredArgs: ["agents"],
    apply: (a) => publicAgents(a),
  },
  {
    name: "publicMonitorInventory",
    description: "Project monitor discovery fields without request credentials.",
    requiredArgs: ["monitors"],
    apply: (a) => publicMonitorInventory(a),
  },
  {
    name: "inventorySummary",
    description: "Counts monitors by type, workflows, schedules and agents.",
    requiredArgs: ["monitors", "workflows", "schedules", "agents"],
    apply: (a) => inventorySummary(a),
  },
  {
    name: "normalizePerformanceGroups",
    description: "Consistent API/browser performance rows with safe availability.",
    requiredArgs: ["results", "kind"],
    apply: (a) => normalizePerformanceGroups(a),
  },
  {
    name: "buildRegionalEvidence",
    description: "Baseline-relative regional deltas with quality flags (no significance claims).",
    requiredArgs: ["apiResults", "browserResults", "baselineLocationId", "locationIds"],
    optionalArgs: ["measure", "minSamples"],
    apply: (a) => buildRegionalEvidence(a),
  },
  {
    name: "planMonitoringConfiguration",
    description: "Compares a desired demo configuration with inventory; returns a non-mutating action manifest.",
    requiredArgs: ["desired", "monitors", "workflows", "schedules", "agents", "projectId"],
    apply: (a) => planMonitoringConfiguration(a),
    publish: (plan) => publicPlan(plan as ConfigurationPlan),
  },
  {
    name: "summarizeRunOutcome",
    description: "Pass/fail outcome from a get-result meta block.",
    requiredArgs: ["resultId", "meta"],
    apply: (a, ctx) => summarizeRunOutcome(a, ctx),
  },
  {
    name: "findResources",
    description: "Filter inventory by name/url/tag/type/ids with schedule and workflow membership.",
    requiredArgs: ["monitors", "workflows", "schedules", "filters"],
    apply: (a) => findResources(a),
  },
  {
    name: "summarizeFailures",
    description: "Group FAIL/WARNING results by monitor with counts, locations, HTTP codes and samples.",
    requiredArgs: ["failures", "warnings"],
    optionalArgs: ["includeWarnings", "limit", "window", "failuresTruncated", "warningsTruncated"],
    apply: (a, ctx) => summarizeFailures(a, ctx),
  },
  {
    name: "summarizeResultDetail",
    description: "Whitelisted evidence from a get-result?mode=full response.",
    requiredArgs: ["result"],
    apply: (a, ctx) => summarizeResultDetail(a, ctx),
  },
];

export const TRANSFORMS: ReadonlyMap<string, Transform> = new Map(all.map((t) => [t.name, t]));
