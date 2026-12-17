/**
 * Allowlisted, deterministic transforms that workflows may reference through
 * `x-apicontext-transforms`. Transforms are plain TypeScript functions reviewed
 * like any other code — YAML can only name them and pass arguments, never
 * supply logic.
 */
import { inventorySummary } from "./inventorySummary";
import { buildRegionalEvidence, normalizePerformanceGroups } from "./performance";
import { planMonitoringConfiguration } from "./planner/planMonitoringConfiguration";
import { summarizeRunOutcome } from "./runOutcome";
import { findResources } from "./findResources";
import { hostnameFindings } from "./hostnameFindings";
import { hostnameSummary } from "./hostnameSummary";
import { summarizeFailures } from "./failures";
import { summarizeResultDetail } from "./resultDetail";
import { TransformInputError } from "./errors";
import { publicAgents, publicMonitorIdentity, publicMonitorInventory } from "./inventoryExposure";
import { performanceQuality } from "./performanceQuality";

export { TransformInputError };

export interface Transform {
  name: string;
  description: string;
  /** Argument names the transform requires. Checked at build time. */
  requiredArgs: string[];
  /** Arguments that may be supplied. Checked at build time. */
  optionalArgs?: string[];
  /** Pure function of its (already-resolved) arguments. Throw TransformInputError on bad input. */
  apply(args: Record<string, unknown>): unknown | Promise<unknown>;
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
    name: "performanceQuality",
    description: "Annotate conflicting performance coverage and sample counts without inferring health.",
    requiredArgs: ["results", "window", "requestedFrom", "requestedTo"],
    apply: (a) => performanceQuality(a),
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
  },
  {
    name: "summarizeRunOutcome",
    description: "Pass/fail outcome from a get-result meta block.",
    requiredArgs: ["resultId", "meta"],
    apply: (a) => summarizeRunOutcome(a),
  },
  {
    name: "findResources",
    description: "Filter inventory by name/url/tag/type/ids with schedule and workflow membership.",
    requiredArgs: ["monitors", "workflows", "schedules", "filters"],
    apply: (a) => findResources(a),
  },
  {
    name: "hostnameFindings",
    description: "Find recent existing failure evidence for an exact hostname; never asserts overall health.",
    requiredArgs: ["hostname", "failures", "warnings", "slow", "window"],
    apply: (a) => hostnameFindings(a),
  },
  {
    name: "hostnameSummary",
    description: "Comprehensive hostname health summary with observations, coverage gaps, and next steps; never asserts overall health.",
    requiredArgs: ["hostname", "window", "apiResults", "browserResults", "apiWindow", "browserWindow", "apiQuality", "browserQuality", "failures", "warnings", "slow"],
    optionalArgs: ["passes"],
    apply: (a) => hostnameSummary({ ...a, findings: hostnameFindings(a) }),
  },
  {
    name: "summarizeFailures",
    description: "Group FAIL/WARNING results by monitor with counts, locations, HTTP codes and samples.",
    requiredArgs: ["failures", "warnings"],
    optionalArgs: ["includeWarnings", "limit", "window"],
    apply: (a) => summarizeFailures(a),
  },
  {
    name: "summarizeResultDetail",
    description: "Whitelisted evidence from a get-result?mode=full response.",
    requiredArgs: ["result"],
    apply: (a) => summarizeResultDetail(a),
  },
];

export const TRANSFORMS: ReadonlyMap<string, Transform> = new Map(all.map((t) => [t.name, t]));
