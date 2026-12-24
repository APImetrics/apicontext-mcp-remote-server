/**
 * Removing credentials from URLs and free text before they reach an MCP client.
 * These are pattern-based: they cover the common shapes, not every possible one.
 */

export const REDACTED = "[redacted]";
const PATH_REDACTED = "redacted";

/** Segments after one of these are treated as the credential itself (webhook-style URLs). */
const CREDENTIAL_MARKER = /^(web-?hooks?|webhookb2|hooks|tokens?|secrets?|keys?|api[-_]?keys?)$/i;

function looksLikeSecret(segment: string): boolean {
  let s = segment;
  try {
    s = decodeURIComponent(segment);
  } catch {
    // keep the raw segment
  }
  if (/^bot\d+:[\w-]+$/.test(s)) return true;
  // A long unbroken run of letters and digits. UUID groups are at most 12 characters, so resource ids survive.
  return s.split(/[-_.~:@,;=]/).some((p) => p.length >= 16 && /[a-z]/i.test(p) && /\d/.test(p));
}

/** A URL path with credential-looking segments replaced. */
export function redactPath(path: string, host = ""): string {
  let marked = false;
  return path
    .split("/")
    .map((segment, i) => {
      if (!segment) return segment;
      // On a hooks.* host, everything after the first segment addresses one hook.
      if (marked || (/^hooks?\./i.test(host) && i > 1)) return PATH_REDACTED;
      if (CREDENTIAL_MARKER.test(segment)) {
        marked = true;
        return segment;
      }
      return looksLikeSecret(segment) ? PATH_REDACTED : segment;
    })
    .join("/");
}

/** Credentials that appear inside free text: auth schemes, URL userinfo, query strings and paths, key=value pairs. */
export function redactText(text: string): string {
  return text
    .replace(/\b(Bearer|Basic|Token)\s+[^\s"',;]+/gi, "$1 [redacted]")
    .replace(/(https?:\/\/)[^\s/@"']+@/gi, "$1[redacted]@")
    .replace(/(https?:\/\/(?:(?!https?:\/\/)[^\s?#"'])*)[?#][^\s"']*/gi, "$1?[redacted]")
    .replace(/(https?:\/\/)([^\s/?#"']+)(\/[^\s?#"']*)/gi, (_, scheme: string, host: string, path: string) =>
      `${scheme}${host}${redactPath(path, host.replace(/^.*@/, ""))}`)
    .replace(/((?:token|secret|password|api[-_]?key|signature|sig)\s*[=:]\s*)[^\s&"',;]+/gi, "$1[redacted]");
}
