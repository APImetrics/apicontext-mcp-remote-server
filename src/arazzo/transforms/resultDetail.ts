import { TransformInputError } from "./errors";

const MAX_MESSAGES = 20;
const MAX_FATAL_MESSAGES = 5;
/** Agent log lines kept: the first LOG_HEAD and last LOG_TAIL when there are more. */
const LOG_HEAD = 10;
const LOG_TAIL = 20;
const MAX_LINE_CHARS = 200;
const SENSITIVE = /token|secret|password|authorization|cookie|api[-_]?key|set-cookie/i;
/** curl names the user it authenticates as ("Server auth using Basic with user 'x'"). */
const LOG_SENSITIVE = new RegExp(`${SENSITIVE.source}|\\bauth using\\b|with user\\b`, "i");
/** Query strings can carry credentials, so URLs and paths keep no query (`?…` holding `=` or `&`). */
const QUERY = /(^|[^\s'"?])\?(?=[^\s'"]*[=&])[^\s'"]*/g;
/** Credentials embedded in a URL (scheme://user:pass@host). */
const USERINFO = /(\b[a-z][a-z0-9+.-]*:\/\/)[^\s'"/@]+@/gi;
/** The server certificate block of the agent log; certificates are never returned. */
const CERTIFICATE_LINE = /^(server certificate:|subject:|issuer:|start date:|expire date:|subjectaltname:|certificate level \d)/i;

export type FailureStage = "dns" | "connect" | "tls" | "response" | "unknown";
export type FailureReason =
  | "resolve_failed"
  | "refused"
  | "unreachable"
  | "timeout"
  | "reset"
  | "certificate"
  | "tls_error";

/**
 * Whitelist a `get-result?mode=full` response down to incident evidence.
 * Request/response bodies, headers and certificates are never passed through;
 * free-text messages and agent log lines are bounded and redacted.
 */
export function summarizeResultDetail(args: Record<string, unknown>) {
  const { result } = args;
  if (!result || typeof result !== "object") throw new TransformInputError("summarizeResultDetail: `result` must be the get-result response");
  const r = result as Record<string, any>;
  const m: Record<string, any> = r.meta ?? {};
  const timing: Record<string, any> = r.timing ?? m.timing ?? {};
  const category = typeof m.result_category === "string" ? m.result_category.toUpperCase() : null;
  const httpCode = typeof m.http_code === "number" || typeof m.http_code === "string" ? Number(m.http_code) : null;
  const url = str(m.url);

  const allMessages = lines(r.messages ?? m.messages);
  const allFatalMessages = lines(r.fatal_messages ?? m.fatal_messages);
  const allLog = lines(r.log_messages ?? r.log ?? m.log_messages);
  const safeMessages = redactLines(allMessages, sensitiveKey);
  const safeFatalMessages = redactLines(allFatalMessages, sensitiveKey);
  const logWithoutCertificates = allLog.filter((l) => !CERTIFICATE_LINE.test(l));
  // Agent log lines are raw client output, so any mention of a sensitive word drops the line.
  const log = redactLines(logWithoutCertificates, (l) => LOG_SENSITIVE.test(l));
  const messages = safeMessages.slice(0, MAX_MESSAGES);
  const fatalMessages = safeFatalMessages.slice(0, MAX_FATAL_MESSAGES);
  // Counts only, taken before the length limits: lines cut for length are not withheld.
  const withheld = {
    sensitiveLines:
      allMessages.length - safeMessages.length +
      (allFatalMessages.length - safeFatalMessages.length) +
      (logWithoutCertificates.length - log.length),
    certificateLines: allLog.length - logWithoutCertificates.length,
  };

  const target = connectionTarget(m, log);
  const noResponse = httpCode === null || httpCode === 0;
  const failed = category !== null && category !== "PASS" && category !== "SLOW";

  return {
    resultId: typeof r.id === "string" ? r.id : null,
    passed: category !== null ? category === "PASS" || category === "SLOW" : null,
    category,
    result: str(m.result),
    callId: str(m.call_id),
    callName: str(m.call_name),
    url: url ? scrub(url) : null,
    domain: str(m.domain),
    locationId: str(m.location_id),
    agentType: str(m.agent_type),
    startTime: str(m.start_time),
    httpCode,
    isRetry: typeof m.is_retry === "boolean" ? m.is_retry : null,
    connection: {
      sourceIp: publicIp(str(m.source_ip)),
      destIp: target.ip,
      destPort: target.port,
      tlsVersion: str(m.tls_version),
    },
    failure: failed && noResponse ? classifyFailure(log, [...messages, ...fatalMessages], url) : null,
    timingMs: {
      dns: num(timing.dns),
      tcp: num(timing.tcp),
      handshake: num(timing.handshake),
      upload: num(timing.upload),
      processing: num(timing.processing),
      download: num(timing.download),
      total: num(timing.total),
    },
    fatalMessages,
    messages,
    log: headAndTail(log),
    withheld,
    note:
      "Request and response bodies, headers and certificates are intentionally omitted. " +
      "log is the agent's connection log; failure is inferred from it and is null when the result got an HTTP response or no failure pattern matched." +
      (withheld.sensitiveLines || withheld.certificateLines
        ? ` Withheld: ${withheld.sensitiveLines} sensitive line(s) and ${withheld.certificateLines} certificate line(s), so log and messages are not complete.`
        : ""),
  };
}

/** Where the agent connected, or tried to: the result's dest_ip, else the last "Trying" log line. */
function connectionTarget(m: Record<string, any>, log: string[]): { ip: string | null; port: number | null } {
  let ip = str(m.dest_ip);
  let port = typeof m.dest_port === "number" && m.dest_port > 0 ? m.dest_port : null;
  if (ip && port) return { ip, port };
  for (let i = log.length - 1; i >= 0; i--) {
    // curl writes "Trying 203.0.113.1:443..." or "Trying [2001:db8::1]:443...".
    const t = /Trying (?:\[([0-9A-Fa-f:.]+)\]|(\d{1,3}(?:\.\d{1,3}){3})):(\d+)/.exec(log[i]);
    if (!t) continue;
    const triedIp = t[1] ?? t[2];
    if (!ip || ip === triedIp) {
      ip = triedIp;
      port = port ?? Number(t[3]);
    }
    break;
  }
  return { ip, port };
}

/**
 * Which stage a no-response failure stopped at, from the agent log. The
 * result's timing fields cannot answer this: tcp is null even when the
 * connection opened and the TLS handshake then stalled.
 */
function classifyFailure(log: string[], messages: string[], url: string | null) {
  const text = [...log, ...messages];
  const find = (re: RegExp) => text.find((l) => re.test(l)) ?? null;

  const connected = log.some((l) => /^Connected to /.test(l));
  const tlsDone = log.some((l) => /^SSL connection using /.test(l));
  const https = /^https:/i.test(url ?? "");
  const stageFromLog = (): FailureStage => {
    if (!log.length) return "unknown";
    if (!connected) return "connect";
    if (https && !tlsDone) return "tls";
    return "response";
  };

  const rules: [RegExp, FailureStage | null, FailureReason][] = [
    [/could not resolve|couldn't resolve|name or service not known|nxdomain/i, "dns", "resolve_failed"],
    [/connection refused/i, "connect", "refused"],
    [/no route to host|network is unreachable/i, "connect", "unreachable"],
    [/ssl certificate problem|certificate verify failed|certificate has expired/i, "tls", "certificate"],
    [/ssl_error|ssl routines|tls alert|handshake failure/i, "tls", "tls_error"],
    [/connection reset|recv failure|send failure|empty reply from server/i, null, "reset"],
    [/timed out|timeout was reached/i, null, "timeout"],
  ];
  for (const [re, stage, reason] of rules) {
    const evidence = find(re);
    if (evidence) return { stage: stage ?? stageFromLog(), reason, evidence };
  }
  return null;
}

function sensitiveKey(line: string): boolean {
  return SENSITIVE.test(line.split(/[:=]/)[0]);
}

function lines(v: unknown): string[] {
  const out: string[] = [];
  const collect = (x: unknown) => {
    if (typeof x === "string") {
      const t = x.trim();
      if (t) out.push(t);
    } else if (Array.isArray(x)) x.forEach(collect);
    else if (x && typeof x === "object") {
      const o = x as Record<string, unknown>;
      collect(o.message ?? o.text ?? o.msg);
    }
  };
  collect(v);
  return out;
}

function redactLines(input: string[], drop: (line: string) => boolean): string[] {
  return input
    .filter((l) => !drop(l))
    .map(scrub)
    .map((l) => (l.length > MAX_LINE_CHARS ? `${l.slice(0, MAX_LINE_CHARS)}…` : l));
}

function scrub(line: string): string {
  return line.replace(USERINFO, "$1").replace(QUERY, "$1");
}

/** Keep both ends of a long log: how the connection started and where it stopped. */
function headAndTail(input: string[]): string[] {
  if (input.length <= LOG_HEAD + LOG_TAIL) return input;
  const omitted = input.length - LOG_HEAD - LOG_TAIL;
  return [...input.slice(0, LOG_HEAD), `… ${omitted} line(s) omitted …`, ...input.slice(-LOG_TAIL)];
}

/**
 * The agent's source address, only when it is public: that is the address a
 * target's firewall sees. Container and private addresses are not useful to
 * a customer and are returned as null.
 */
function publicIp(ip: string | null): string | null {
  if (!ip) return null;
  const v4 = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(ip);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    const priv =
      a === 10 || a === 127 || a === 0 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254) ||
      (a === 100 && b >= 64 && b <= 127);
    return priv ? null : ip;
  }
  const lower = ip.toLowerCase();
  if (!/^[0-9a-f:]+$/.test(lower) || !lower.includes(":")) return null;
  // ::ffff:a.b.c.d (IPv4-mapped) fails the hex check above; mapped addresses
  // in hex form, loopback, unique-local and link-local are not public.
  if (lower === "::1" || lower === "::" || lower.startsWith("::ffff:") || /^f[cd]/.test(lower) || /^fe[89ab]/.test(lower)) return null;
  return ip;
}

function str(v: unknown): string | null {
  return typeof v === "string" && v ? v : null;
}

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}
