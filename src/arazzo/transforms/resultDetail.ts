import { TransformInputError } from "./errors";

const MAX_MESSAGES = 5;
const MAX_MESSAGE_CHARS = 200;
const SENSITIVE = /token|secret|password|authorization|cookie|api[-_]?key|set-cookie/i;

/**
 * Whitelist a `get-result?mode=full` response down to incident evidence.
 * Request/response bodies, headers and certificates are never passed through;
 * free-text messages are bounded and redacted.
 */
export function summarizeResultDetail(args: Record<string, unknown>) {
  const { result } = args;
  if (!result || typeof result !== "object") throw new TransformInputError("summarizeResultDetail: `result` must be the get-result response");
  const r = result as Record<string, any>;
  const m: Record<string, any> = r.meta ?? {};
  const timing: Record<string, any> = r.timing ?? m.timing ?? {};
  const category = typeof m.result_category === "string" ? m.result_category.toUpperCase() : null;

  const messages: string[] = [];
  const collect = (v: unknown) => {
    if (messages.length >= MAX_MESSAGES) return;
    if (typeof v === "string") {
      const t = v.trim();
      if (t && !SENSITIVE.test(t.split(/[:=]/)[0])) messages.push(t.length > MAX_MESSAGE_CHARS ? `${t.slice(0, MAX_MESSAGE_CHARS)}…` : t);
    } else if (Array.isArray(v)) v.forEach(collect);
    else if (v && typeof v === "object") {
      const o = v as Record<string, unknown>;
      collect(o.message ?? o.text ?? o.msg);
    }
  };
  collect(r.messages ?? m.messages);
  collect(r.log_messages ?? r.log ?? m.log_messages);

  return {
    resultId: typeof r.id === "string" ? r.id : null,
    passed: category !== null ? category === "PASS" || category === "SLOW" : null,
    category,
    result: str(m.result),
    callId: str(m.call_id),
    callName: str(m.call_name),
    url: str(m.url),
    domain: str(m.domain),
    locationId: str(m.location_id),
    agentType: str(m.agent_type),
    startTime: str(m.start_time),
    httpCode: typeof m.http_code === "number" || typeof m.http_code === "string" ? Number(m.http_code) : null,
    isRetry: typeof m.is_retry === "boolean" ? m.is_retry : null,
    timingMs: {
      dns: num(timing.dns),
      tcp: num(timing.tcp),
      handshake: num(timing.handshake),
      upload: num(timing.upload),
      processing: num(timing.processing),
      download: num(timing.download),
      total: num(timing.total),
    },
    messages,
    note: "Request and response bodies, headers and certificates are intentionally omitted.",
  };
}

function str(v: unknown): string | null {
  return typeof v === "string" && v ? v : null;
}

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}
