import express, { Router } from "express";
import { rateLimit } from "express-rate-limit";
import type { ApimOAuthProvider } from "./provider";
import { LoginError } from "./provider";
import { ICON_PNG } from "./icon";

/**
 * The human-facing pages, and the OAuth legs the SDK's router does not own:
 *   POST /consent   → the user answers the consent page /authorize showed; on to Auth0, or
 *                     back to the client with access_denied.
 *   GET /callback   → Auth0 sends the user back here; the provider finishes the login
 *                     and we forward the MCP client's own authorization code.
 * Both only accept the browser that opened /authorize (src/auth/consent.ts).
 * (/authorize, /token, /register and the metadata documents are the SDK router's.)
 */
export function authRouter(provider: ApimOAuthProvider): Router {
  const r = Router();

  // The same allowance per address as the SDK gives /authorize, whose page this form is.
  const consentLimit = rateLimit({ windowMs: 15 * 60 * 1000, limit: 100, standardHeaders: true, legacyHeaders: false });

  r.post("/consent", consentLimit, express.urlencoded({ extended: false, limit: "4kb" }), async (req, res) => {
    // A browser names the page a form was posted from; one of ours is the only acceptable answer. (The binding cookie,
    // SameSite=Lax, already stays behind on a cross-site post; this refuses one outright.)
    const origin = req.header("origin");
    if (origin !== undefined && origin !== provider.origin) {
      res.status(403).type("text").send("This form can only be submitted from this site");
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const { login, decision } = body;
    if (typeof login !== "string" || (decision !== "allow" && decision !== "deny")) {
      res.status(400).type("text").send("Missing or invalid consent decision");
      return;
    }
    try {
      res.redirect(302, await provider.decideConsent(login, decision === "allow", req, res));
    } catch (e) {
      if (e instanceof LoginError) {
        res.status(400).type("text").send(e.message);
        return;
      }
      console.error(JSON.stringify({ event: "consent_failed", message: e instanceof Error ? e.message : String(e) }));
      res.status(500).type("text").send("Something went wrong recording your answer — please start connecting again");
    }
  });

  r.get("/callback", async (req, res) => {
    const q = req.query as Record<string, string | undefined>;
    if (q.error) {
      // Auth0 could not sign the user in (or they cancelled there): send them back to the client with the error, so it
      // stops waiting. Only when the login is this browser's; otherwise just say what happened.
      try {
        if (!q.state) throw new LoginError("Missing state");
        res.redirect(302, await provider.failLogin(q.state, q.error, q.error_description, req, res));
      } catch (e) {
        if (!(e instanceof LoginError)) console.error(JSON.stringify({ event: "login_failed", message: e instanceof Error ? e.message : String(e) }));
        res.status(400).type("text").send(`Login failed: ${q.error} ${q.error_description ?? ""}`);
      }
      return;
    }
    if (!q.code || !q.state) {
      res.status(400).type("text").send("Missing code or state");
      return;
    }
    try {
      res.redirect(302, await provider.completeLogin(q.state, q.code, req, res));
    } catch (e) {
      if (e instanceof LoginError) {
        res.status(400).type("text").send(e.message);
        return;
      }
      console.error(JSON.stringify({ event: "login_failed", message: e instanceof Error ? e.message : String(e) }));
      res.status(502).type("text").send("Login failed while talking to the identity provider — please try again");
    }
  });

  // Basic landing page (helps humans who open the host directly).
  r.get("/", (_req, res) => {
    res.type("text").send("APIcontext MCP server. Connect an MCP client to /mcp. Privacy: /privacy");
  });

  // Connector icon, named in the MCP server's implementation info; also the favicon, for clients that show the host's.
  for (const path of ["/icon.png", "/favicon.ico"]) {
    r.get(path, (_req, res) => {
      res.set("cache-control", "public, max-age=86400").type("image/png").send(ICON_PNG);
    });
  }
  // The icon's earlier address, still named by sessions that started before it moved.
  r.get("/icon.svg", (_req, res) => {
    res.redirect(301, "/icon.png");
  });

  // Privacy notice for the connector listing. Replace with the published policy.
  r.get("/privacy", (_req, res) => {
    res.type("html").send(PRIVACY_HTML);
  });

  r.get("/healthz", (_req, res) => {
    res.type("text").send("ok");
  });

  return r;
}

const PRIVACY_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>APIcontext MCP — Privacy</title>
<style>body{font-family:system-ui,sans-serif;max-width:720px;margin:3rem auto;padding:0 1rem;line-height:1.5;color:#0f172a}</style></head>
<body><h1>APIcontext MCP server — privacy notice</h1>
<p><strong>Placeholder — replace with the published APIcontext privacy policy before listing.</strong></p>
<ul>
<li>Sign-in uses your existing APIcontext account via Auth0. The server stores an encrypted grant (identity and access tokens) and your selected project in Google Cloud Firestore for up to 30 days after your last use of the connection.</li>
<li>Tool calls read monitoring data from your selected APIcontext project on your behalf. Request and response bodies of monitored endpoints are never returned to the AI client.</li>
<li>Structured logs record workflow, step, operation, status and timing — never credentials or payloads.</li>
<li>Contact: support@apicontext.com</li>
</ul></body></html>`;
