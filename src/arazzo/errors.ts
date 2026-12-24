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
  // Inside headers and parameters every value can be a credential, whatever its name, so string leaves keep only a
  // header name and the other scalars are dropped.
  if (typeof value === "string") return inHeaders ? headerLine(value) : redactText(value);
  if (inHeaders && (typeof value === "number" || typeof value === "boolean")) return "[redacted]";
  if (Array.isArray(value)) return value.slice(0, 5).map((v) => redact(v, depth + 1, inHeaders));
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    // Header lists arrive as { key|name: "Authorization", value: "..." } pairs; only a pair's name field is kept.
    const label = [obj.key, obj.name, obj.header].find((x) => typeof x === "string") as string | undefined;
    const sensitivePair = label !== undefined && SENSITIVE_KEY.test(label);
    const isPair = label !== undefined && "value" in obj;
    // A ValidationError item locates the bad field in `loc`; the offending `input` and `ctx` can carry credentials.
    const errorItem = Array.isArray(obj.loc);
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      const nameField = inHeaders && isPair && (k === "key" || k === "name" || k === "header");
      const hidden =
        SENSITIVE_KEY.test(k) ||
        ((sensitivePair || inHeaders) && k === "value") ||
        (inHeaders && !nameField && typeof v !== "object") ||
        (errorItem && (k === "input" || k === "ctx"));
      const nested = inHeaders || /^(headers|parameters)$/i.test(k);
      const headerBlock = /^headers$/i.test(k);
      // A header string is sanitized by headerLines alone; recursing would collapse it to its first line.
      out[k] =
        hidden
          ? "[redacted]"
          : headerBlock && typeof v === "string"
            ? headerLines(v)
            : nameField && typeof v === "string"
              ? redactText(v)
              : redact(headerBlock ? headerLines(v) : v, depth + 1, nested);
    }
    return out;
  }
  return value;
}

/** Headers given as "Name: value" text keep their names only. Lists of pairs and maps are left to redact. */
function headerLines(headers: unknown): unknown {
  if (typeof headers === "string") return headers.split(/\r?\n/).filter(Boolean).map(headerLine).join("\n");
  return Array.isArray(headers) ? headers.map((h) => (typeof h === "string" ? headerLine(h) : h)) : headers;
}

/** A header line keeps its name only: "Name: x" becomes "Name: [redacted]", a bare string "[redacted]". */
function headerLine(l: string): string {
  const name = /^\s*(:?[!#$%&'*+.^`|~\w-]+)\s*:/.exec(l)?.[1];
  return name ? `${name}: [redacted]` : l.trim() && "[redacted]";
}
