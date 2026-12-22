import { redactText } from "./redaction";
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

function redact(value: unknown, depth: number, inHeaders = false): unknown {
  if (depth > 6) return "[…]";
  if (typeof value === "string") return redactText(value);
  if (Array.isArray(value)) return value.slice(0, 5).map((v) => redact(v, depth + 1, inHeaders));
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    // Header lists arrive as { key|name: "Authorization", value: "..." } pairs. Any header or parameter value can be a
    // credential, whatever its name, so inside those lists and maps only the names are kept.
    const label = [obj.key, obj.name, obj.header].find((x) => typeof x === "string") as string | undefined;
    const sensitivePair = label !== undefined && SENSITIVE_KEY.test(label);
    const isPair = label !== undefined && "value" in obj;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      const hidden =
        SENSITIVE_KEY.test(k) ||
        ((sensitivePair || inHeaders) && k === "value") ||
        (inHeaders && !isPair && typeof v !== "object");
      const nested = inHeaders || /^(headers|parameters)$/i.test(k);
      out[k] = hidden ? "[redacted]" : redact(/^headers$/i.test(k) ? headerLines(v) : v, depth + 1, nested);
    }
    return out;
  }
  return value;
}

/** Headers given as "Name: value" text keep their names only. Lists of pairs and maps are left to redact. */
function headerLines(headers: unknown): unknown {
  const line = (l: string) => {
    const name = /^\s*(:?[!#$%&'*+.^`|~\w-]+)\s*:/.exec(l)?.[1];
    return name ? `${name}: [redacted]` : l.trim() && "[redacted]";
  };
  if (typeof headers === "string") return headers.split(/\r?\n/).filter(Boolean).map(line).join("\n");
  return Array.isArray(headers) ? headers.map((h) => (typeof h === "string" ? line(h) : h)) : headers;
}
