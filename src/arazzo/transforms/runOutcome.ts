import { redactText } from "../redaction";
import { TransformInputError } from "./errors";
import { resultProject, resultUrl, type ResultContext } from "./resultLink";

const PASSING = new Set(["PASS", "SLOW"]);

/** Normalize a get-result `meta` block into a small pass/fail outcome. */
export function summarizeRunOutcome(args: Record<string, unknown>, ctx: ResultContext = {}) {
  const { resultId, meta } = args;
  if (typeof resultId !== "string" || !resultId) throw new TransformInputError("summarizeRunOutcome: `resultId` must be a string");
  if (!meta || typeof meta !== "object") throw new TransformInputError("summarizeRunOutcome: `meta` must be the result meta object");
  const m = meta as Record<string, unknown>;
  const category = typeof m.result_category === "string" ? m.result_category.toUpperCase() : null;
  return {
    resultId,
    resultUrl: resultUrl(ctx, resultId),
    ...resultProject(ctx, m.project_id),
    passed: category !== null ? PASSING.has(category) : null,
    category,
    result: typeof m.result === "string" ? redactText(m.result) : null,
    locationId: typeof m.location_id === "string" ? m.location_id : null,
    agentType: typeof m.agent_type === "string" ? m.agent_type : null,
    callName: typeof m.call_name === "string" ? m.call_name : null,
    startTime: typeof m.start_time === "string" ? m.start_time : null,
  };
}
