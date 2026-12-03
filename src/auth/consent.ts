import type { Request, Response } from "express";
import type { OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js";
import { isClientIdMetadataUrl, isLoopbackHostname } from "./cimd";
import { randomToken } from "./crypto";

/**
 * The two things that stop a login being started by one party and finished by
 * another (the confused-deputy attack on an OAuth proxy):
 *
 * - The consent page. Anyone may register a client with any redirect URI, and
 *   Auth0 lets a user who is already signed in straight through, so without a
 *   page of our own a link to /authorize would hand that user's access to
 *   whoever registered the client. The page names the client and, above all,
 *   where the user will be sent, and nothing goes to Auth0 until they agree.
 *
 * - The browser binding. /authorize sets a random cookie, one per login, and
 *   the pending login remembers its name and the hash of its value; the
 *   consent decision and Auth0's return to /callback must come from the
 *   browser that holds it. A login someone started in their
 *   own browser cannot be finished in someone else's.
 */

/** How long a login may take, from /authorize to /callback: reading the consent page, then signing in at Auth0. */
export const PENDING_LOGIN_TTL_S = 10 * 60;

const COOKIE_BASE = "mcp_login";

/**
 * The binding cookie's name for one login. Every login has a cookie of its own, so logins started side by side in
 * one browser, even at the same instant, never overwrite each other's. `__Host-` prefixed when the server is served
 * over HTTPS (the cookie must be Secure then), so a sibling domain cannot plant one.
 */
function cookieName(bindingKey: string, secure: boolean): string {
  return `${secure ? "__Host-" : ""}${COOKIE_BASE}_${bindingKey}`;
}

/** A new login's binding: the cookie's random value, and the random key that names the cookie. */
export function newBinding(): { value: string; key: string } {
  return { value: randomToken(), key: randomToken(12) };
}

/** The value of the binding cookie for login `bindingKey`, if this browser sent one that looks like ours. */
export function readBinding(req: Request, bindingKey: string, secure: boolean): string | undefined {
  const name = cookieName(bindingKey, secure);
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0 || part.slice(0, eq).trim() !== name) continue;
    const value = part.slice(eq + 1).trim();
    return /^[A-Za-z0-9_-]{43}$/.test(value) ? value : undefined;
  }
  return undefined;
}

/** HttpOnly, and SameSite=Lax: sent on the top-level redirect back from Auth0, but not on a cross-site form post. */
const cookieOptions = (secure: boolean) => ({ path: "/", httpOnly: true, sameSite: "lax" as const, secure });

/**
 * Set a login's binding cookie, for as long as the pending login lasts. Being SameSite=Lax, it stays behind on a
 * cross-site post, so another site cannot submit the consent form for the user.
 */
export function setBinding(res: Response, binding: { value: string; key: string }, secure: boolean): void {
  res.cookie(cookieName(binding.key, secure), binding.value, { ...cookieOptions(secure), maxAge: PENDING_LOGIN_TTL_S * 1000 });
}

/** Remove a finished login's cookie, so a browser that connects often does not collect them for ten minutes each. */
export function clearBinding(res: Response, bindingKey: string, secure: boolean): void {
  res.clearCookie(cookieName(bindingKey, secure), cookieOptions(secure));
}

/** Headers for the consent page: never framed (no clickjacking the Allow button), never cached, no scripts. */
export function setPageHeaders(res: Response): void {
  res.set({
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'",
    "x-frame-options": "DENY",
    "cache-control": "no-store",
    // Not no-referrer: under that policy browsers send `Origin: null` with the form post, and /consent refuses it.
    "referrer-policy": "same-origin",
    "x-content-type-options": "nosniff",
  });
}

const escapeHtml = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/**
 * Where the user will be sent: the host is what matters, and the only part shown, except for a loopback address
 * (a native app on this computer) and a URI with no host at all (a custom scheme), which are shown in full.
 */
export function describeRedirect(redirectUri: string): string {
  const u = new URL(redirectUri);
  if (!u.host) return redirectUri;
  if (isLoopbackHostname(u.hostname)) return `${u.host} (an app on this computer)`;
  return u.protocol === "https:" ? u.host : `${u.protocol}//${u.host}`;
}

export function consentPage(client: OAuthClientInformationFull, redirectUri: string, loginId: string): string {
  const name = (client.client_name ?? "").trim().slice(0, 100) || "An unnamed application";
  // A metadata document client is identified by where its document lives; a dynamically registered one only by the
  // name it gave itself, which proves nothing.
  const identity = isClientIdMetadataUrl(client.client_id)
    ? `Identified by its metadata at <strong>${escapeHtml(new URL(client.client_id).host)}</strong>.`
    : "The name was supplied by the application itself and has not been verified.";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Connect to APIContext</title><link rel="icon" href="/icon.png">
<style>
body{font-family:system-ui,sans-serif;max-width:560px;margin:3rem auto;padding:0 1rem;line-height:1.5;color:#0f172a}
.box{border:1px solid #cbd5e1;border-radius:8px;padding:1rem 1.25rem;margin:1.25rem 0}
.dest{font-size:1.15rem;font-weight:600;word-break:break-all}
.note{color:#475569;font-size:.9rem}
.actions{display:flex;gap:.75rem;margin-top:1.5rem}
button{font:inherit;padding:.6rem 1.2rem;border-radius:6px;border:1px solid #0f172a;cursor:pointer}
.allow{background:#0f172a;color:#fff}.deny{background:#fff;color:#0f172a}
</style></head><body>
<h1>Connect an application to your APIContext account?</h1>
<div class="box">
<p><strong>${escapeHtml(name)}</strong> is asking to use APIContext as you: to read your monitoring data and, if you
ask it to, run monitors and change their configuration.</p>
<p class="note">${identity}</p>
<p>After you sign in, you will be sent to:</p>
<p class="dest">${escapeHtml(describeRedirect(redirectUri))}</p>
</div>
<p class="note">Only continue if you started connecting this application yourself, just now, and you recognise that
address. If someone sent you this link, cancel.</p>
<form method="post" action="/consent">
<input type="hidden" name="login" value="${escapeHtml(loginId)}">
<div class="actions">
<button class="allow" type="submit" name="decision" value="allow">Continue to sign in</button>
<button class="deny" type="submit" name="decision" value="deny">Cancel</button>
</div>
</form>
</body></html>`;
}
