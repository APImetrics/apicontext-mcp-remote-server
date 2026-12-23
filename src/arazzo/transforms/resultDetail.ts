import { REDACTED, redactPath, redactText } from "../redaction";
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
  // The result URL's host drives the hooks.* rule when redacting paths found in the log or messages.
  let urlHost = "";
  try {
    urlHost = url ? new URL(url).hostname : "";
  } catch {
    // An unparseable URL simply gives no host rule.
  }

  const messages = boundedLines(r.messages ?? m.messages, MAX_MESSAGES, sensitiveKey, (l) => redactRelativePaths(l, urlHost));
  const fatalMessages = boundedLines(r.fatal_messages ?? m.fatal_messages, MAX_FATAL_MESSAGES, sensitiveKey, (l) => redactRelativePaths(l, urlHost));
  // Agent log lines are raw client output, so a sensitive mention drops the whole entry, not just its line.
  const log = redactLines(
    lines(r.log_messages ?? r.log ?? m.log_messages)
      .filter((entry) => !LOG_SENSITIVE.test(entry) && !CERTIFICATE_LINE.test(entry.trim()))
      .flatMap(splitEntry)
      .map((l) => redactSentLine(l, urlHost))
      .filter((l) => l && !CERTIFICATE_LINE.test(l)),
    (l) => LOG_SENSITIVE.test(l),
  );

  const target = connectionTarget(m, log);
  const noResponse = httpCode === null || httpCode === 0;
  const failed = category !== null && category !== "PASS" && category !== "SLOW";

  return {
    resultId: typeof r.id === "string" ? r.id : null,
    passed: category !== null ? category === "PASS" || category === "SLOW" : null,
    category,
    result: m.result && typeof m.result === "string" ? scrub(m.result) : null,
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
    note:
      "Request and response bodies, headers and certificates are intentionally omitted. " +
      "log is the agent's connection log; failure is inferred from it and is null when the result got an HTTP response or no failure pattern matched.",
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

/** A request line as agents print it without the ">" curl marker: "GET /path HTTP/1.1". */
const REQUEST_LINE = /^[A-Z]+ \/\S* HTTP\/[\d.]+$/;
/** The status line of a response entry; it stays, the headers below it do not. */
const RESPONSE_STATUS = /^HTTP\/[\d.]+ \d{3}/;
/** Relative request paths in free text, e.g. "Calling GET /webhook/x123". */
const METHOD_PATH = /\b(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)(\s+)(\/[^\s?#"']*)/g;

function redactLines(input: string[], drop: (line: string) => boolean, transform: (line: string) => string = (l) => l): string[] {
  return input
    .filter((l) => !drop(l))
    .map(transform)
    .map(scrub)
    .map((l) => (l.length > MAX_LINE_CHARS ? `${l.slice(0, MAX_LINE_CHARS)}…` : l));
}

function scrub(line: string): string {
  return redactText(line.replace(USERINFO, "$1").replace(QUERY, "$1"));
}

/** Relative paths after an HTTP method keep only what redactPath leaves of them. */
function redactRelativePaths(text: string, host: string): string {
  return text.replace(METHOD_PATH, (_, method: string, sep: string, path: string) => `${method}${sep}${redactPath(path, host)}`);
}

/**
 * An entry's lines. In an entry that starts with ">" every line is something the agent sent, unless marked
 * otherwise; a bare request line marks the entry sent too. A response entry keeps its status line and header names
 * only, and never reaches past the first blank line to the body.
 */
function splitEntry(entry: string): string[] {
  const raw = entry.split(/\r?\n/);
  if (/^\s*</.test(raw[0])) {
    const blank = raw.findIndex((l) => !l.trim());
    const kept = (blank === -1 ? raw : raw.slice(0, blank)).map((l) => l.trim()).filter(Boolean);
    return kept.map(redactResponseLine);
  }
  const [first, ...rest] = raw.map((l) => l.trim()).filter(Boolean);
  if (!first) return [];
  if (!first.startsWith(">") && !REQUEST_LINE.test(first)) return [first, ...rest];
  return [first.startsWith(">") ? first : `> ${first}`, ...rest.map((l) => (/^[<>*]/.test(l) ? l : `> ${l}`))];
}

/** A response line: the status line stays, header lines keep their names, anything else is hidden. */
function redactResponseLine(line: string): string {
  const body = line.replace(/^<\s*/, "");
  if (RESPONSE_STATUS.test(body)) return line;
  const name = /^(:?[!#$%&'*+.^`|~\w-]+)\s*:/.exec(body)?.[1];
  return name ? `< ${name}: ${REDACTED}` : `< ${REDACTED}`;
}

/** Headers the agent sends whose values say nothing secret. */
const PLAIN_HEADER = /^(:method|:scheme|:authority|host|user-agent|accept|accept-encoding|content-type|content-length|connection)$/i;

/**
 * A log line for something the agent sent. A monitor's own headers can be named anything, so only plain headers keep
 * their value; the request line and HTTP/2 :path keep the path, with credential-looking segments replaced.
 */
function redactSentLine(line: string, host: string): string {
  const request = /^(>\s*[A-Z]+\s+)(\/[^\s?#]*)(?:[?#]\S*)?(.*)$/.exec(line);
  if (request) return `${request[1]}${redactPath(request[2], host)}${request[3]}`;
  // The HTTP/2 and older curl prefixes keep the same header-name class as the HTTP/1 pattern below.
  const h2 = /^(.*\[HTTP\/[23]\] \[\d+\] \[|(?:\*\s+)?h2h3 \[|(?:\*\s+)?h2 \[)(:?[!#$%&'*+.^`|~\w-]+): (.*)\]$/.exec(line);
  const header = h2 ?? /^(>\s*)([!#$%&'*+.^`|~\w-]+):\s*(.*)$/.exec(line);
  // A sent line in no known shape (a folded header, say) keeps nothing.
  if (!header) return /^>\s*\S/.test(line) ? `> ${REDACTED}` : line;
  const [, prefix, name, value] = header;
  if (PLAIN_HEADER.test(name)) return line;
  const shown = name === ":path" ? redactPath(value.replace(/[?#].*$/, ""), host) : REDACTED;
  return `${prefix}${name}: ${shown}${h2 ? "]" : ""}`;
}

function boundedLines(v: unknown, max: number, drop: (line: string) => boolean, transform: (line: string) => string = (l) => l): string[] {
  return redactLines(lines(v), drop, transform).slice(0, max);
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
