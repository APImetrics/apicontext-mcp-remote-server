import type { ErrorCode } from "./types";

/** An execution failure that is safe to surface through MCP once sanitized. */
export class WorkflowError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly info: {
      stepId?: string;
      operationId?: string;
      httpStatus?: number;
      body?: unknown;
    } = {},
  ) {
    super(message);
    this.name = "WorkflowError";
  }
}

/** Transport-level failure raised by an OperationInvoker. */
export class TransportError extends Error {
  constructor(
    readonly code: "TIMEOUT" | "RESPONSE_TOO_LARGE" | "UPSTREAM_ERROR",
    message: string,
  ) {
    super(message);
    this.name = "TransportError";
  }
}

const SENSITIVE_KEY = /token|secret|password|authorization|cookie|api[-_]?key/i;
const MAX_DETAIL_CHARS = 512;

/**
 * Redact sensitive keys and truncate an upstream body so it can be returned in
 * an error envelope for debugging without leaking credentials or bulk data.
 */
export function sanitizeDetail(body: unknown): string | undefined {
  if (body === undefined || body === null || body === "") return undefined;
  const redacted = redact(body, 0);
  const text = typeof redacted === "string" ? redacted : JSON.stringify(redacted);
  return text.length > MAX_DETAIL_CHARS ? `${text.slice(0, MAX_DETAIL_CHARS)}…` : text;
}

function redact(value: unknown, depth: number): unknown {
  if (depth > 6) return "[…]";
  if (typeof value === "string") return redactText(value);
  if (Array.isArray(value)) return value.slice(0, 5).map((v) => redact(v, depth + 1));
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    // Header lists arrive as { key|name: "Authorization", value: "..." } pairs.
    const label = [obj.key, obj.name, obj.header].find((x) => typeof x === "string") as string | undefined;
    const sensitivePair = label !== undefined && SENSITIVE_KEY.test(label);
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      out[k] = SENSITIVE_KEY.test(k) || (sensitivePair && k === "value") ? "[redacted]" : redact(v, depth + 1);
    }
    return out;
  }
  return value;
}

/** Credentials that appear inside free text: auth schemes, URL userinfo and query strings, key=value pairs. */
function redactText(text: string): string {
  return text
    .replace(/\b(Bearer|Basic|Token)\s+[^\s"',;]+/gi, "$1 [redacted]")
    .replace(/(https?:\/\/)[^\s/@"']+@/gi, "$1[redacted]@")
    .replace(/(https?:\/\/(?:(?!https?:\/\/)[^\s?#"'])*)[?#][^\s"']*/gi, "$1?[redacted]")
    .replace(/((?:token|secret|password|api[-_]?key|signature|sig)\s*[=:]\s*)[^\s&"',;]+/gi, "$1[redacted]");
}
