/**
 * The plan as an MCP client may see it. The full plan copies an existing monitor's headers and URL into `before`, the
 * update body and the restore body so that apply and rollback can preserve them. Apply never reads those from the
 * client: it plans again from live inventory, so the client's copy can leave the values out.
 */
import { REDACTED } from "../../redaction";
import { publicUrl } from "../inventoryExposure";
import { AGENT_HEADER } from "./planMonitoringConfiguration";
import type { ConfigurationPlan, PlanAction } from "./types";

export function publicPlan(plan: ConfigurationPlan): ConfigurationPlan {
  return { ...plan, actions: plan.actions.map(publicAction) };
}

function publicAction(action: PlanAction): PlanAction {
  const rollback = action.rollback;
  return {
    ...action,
    // An update body's URL is the caller's desired one; only its headers come from the existing monitor.
    requestBody: hideHeaders(action.requestBody),
    before: hideUrl(hideHeaders(action.before)),
    rollback: rollback?.requestBody
      ? { ...rollback, requestBody: hideUrl(hideHeaders(rollback.requestBody)) }
      : rollback,
  };
}

/** Keep every header name; keep a value only for the planner's own public header. */
function hideHeaders(value: unknown): unknown {
  if (!isObject(value)) return value;
  const out: Record<string, unknown> = { ...value };
  if (Array.isArray(out.headers)) {
    out.headers = (out.headers as { key: string; value: string }[]).map((h) =>
      h.key === AGENT_HEADER.key && h.value === AGENT_HEADER.value ? h : { key: h.key, value: REDACTED },
    );
  }
  if (isObject(out.request)) out.request = hideHeaders(out.request);
  return out;
}

/** An existing resource's URL (`url`, `request.url` or `setup.url`) without its credentials. */
function hideUrl(value: unknown): unknown {
  if (!isObject(value)) return value;
  const out: Record<string, unknown> = { ...value };
  if (out.url !== undefined) out.url = publicUrl(out.url) ?? REDACTED;
  for (const k of ["request", "setup"]) if (isObject(out[k])) out[k] = hideUrl(out[k]);
  return out;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}
