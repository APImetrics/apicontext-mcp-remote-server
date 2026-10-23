import { Router } from "express";
import type { ApimOAuthProvider } from "./provider";
import { LoginError } from "./provider";

/**
 * The human-facing pages, and the one OAuth leg the SDK's router does not own:
 *   GET /callback   → Auth0 sends the user back here; the provider finishes the login
 *                     and we forward the MCP client's own authorization code.
 * (/authorize, /token, /register and the metadata documents are the SDK router's.)
 */
export function authRouter(provider: ApimOAuthProvider): Router {
  const r = Router();

  r.get("/callback", async (req, res) => {
    const q = req.query as Record<string, string | undefined>;
    if (q.error) {
      res.status(400).type("text").send(`Login failed: ${q.error} ${q.error_description ?? ""}`);
      return;
    }
    if (!q.code || !q.state) {
      res.status(400).type("text").send("Missing code or state");
      return;
    }
    try {
      res.redirect(302, await provider.completeLogin(q.state, q.code));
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
    res.type("text").send("APIcontext MCP server (QC). Connect an MCP client to /mcp. Privacy: /privacy");
  });

  // Connector icon referenced from the MCP server metadata.
  r.get("/icon.svg", (_req, res) => {
    res.set("cache-control", "public, max-age=86400").type("image/svg+xml").send(ICON_SVG);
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

const ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" width="256" height="256">
  <rect width="256" height="256" rx="48" fill="#0f172a"/>
  <text x="128" y="156" font-family="Inter, Helvetica, Arial, sans-serif" font-size="96" font-weight="700" fill="#38bdf8" text-anchor="middle">AC</text>
</svg>`;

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
