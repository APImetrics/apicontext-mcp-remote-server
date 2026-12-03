/**
 * The connector's privacy notice, served at /privacy. It supplements APIContext's published privacy policy
 * (PRIVACY_POLICY_URL, the metadata's op_policy_uri), which does not describe the connector, with what this server
 * itself does. Every statement here must match the code: update it in the same change as anything it describes
 * (what a grant stores and for how long: src/store, src/types.ts; what is logged: src/arazzo/executor.ts,
 * src/apply/executor.ts; what tools return: workflows/*.arazzo.yaml; hosting: terraform/environments.tf).
 */
export const PRIVACY_NOTICE_UPDATED = "December 2, 2026";
/** The support portal, which defines the support channels; APIContext links here rather than naming an address. */
export const SUPPORT_URL = "https://apicontext.com/support";

export function privacyNoticeHtml(policyUrl: string, termsUrl: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>APIContext MCP server: privacy notice</title><link rel="icon" href="/icon.png">
<style>body{font-family:system-ui,sans-serif;max-width:720px;margin:3rem auto;padding:0 1rem;line-height:1.5;color:#0f172a}
h1{font-size:1.6rem}h2{font-size:1.15rem;margin-top:2rem}table{border-collapse:collapse;width:100%}
td,th{border:1px solid #cbd5e1;padding:.4rem .6rem;text-align:left;vertical-align:top}small{color:#475569}</style>
</head><body>
<h1>APIContext MCP server: privacy notice</h1>
<p><small>Last updated: ${PRIVACY_NOTICE_UPDATED}</small></p>

<p>This notice explains how the APIContext MCP server handles data when you connect an AI assistant (such as Claude,
ChatGPT or Cursor) to your APIContext account. The server is operated by APIContext, Inc. This notice supplements the
<a href="${policyUrl}">APIContext Privacy Policy</a> and the <a href="${termsUrl}">APIContext Terms of Service</a>,
which continue to apply. Where this notice is more specific about the MCP server, it describes what the server does.</p>

<h2>Signing in</h2>
<p>You sign in with your existing APIContext account on APIContext's login page, provided by our identity provider,
Auth0. The MCP server never receives your password. Before an assistant is connected, you are asked to approve it.</p>

<h2>What the server stores, and for how long</h2>
<p>To keep an assistant connected, the server stores a connection record (a "grant") in Google Cloud Firestore, hosted
in the United States. A grant holds your APIContext user ID, your name and email address as provided at sign-in, the
access and refresh tokens that let the server call APIContext on your behalf, the permissions granted and the project
you selected. Your name, email address and tokens are encrypted (AES-256-GCM) before they are stored.</p>
<table>
<tr><th>Record</th><th>Kept until</th></tr>
<tr><td>Connection (grant), including encrypted tokens and your selected project</td><td>30 days after the assistant last used the connection</td></tr>
<tr><td>Access token issued to the assistant</td><td>1 hour</td></tr>
<tr><td>Sign-in in progress and authorization code</td><td>10 and 5 minutes</td></tr>
<tr><td>The assistant's app registration (its name and callback addresses, no personal data)</td><td>For an app registered without a secret, as long as its newest connection; otherwise until its registration expires</td></tr>
</table>
<p>Expired records are deleted automatically, normally within a day of expiring.</p>

<h2>What the server does with your account</h2>
<p>When your assistant calls a tool, the server calls the APIContext API as you, in the project you selected, and can
do only what your APIContext account is permitted to do. Most tools only read monitoring data. Two tools change
something: one runs a monitor now (which counts toward your account's usage), and one applies a monitoring plan you have
reviewed. The server does not create projects, manage users or delete data.</p>

<h2>What is sent to your assistant</h2>
<p>Tool results contain monitoring data from your project, such as monitor names, results, timings, locations and
error messages. Monitor results never include the response bodies, headers or certificates of the endpoints you
monitor. The monitor health tool returns a monitor's stored configuration, which can include the request headers and
body that monitor sends, so do not store secrets in a monitor you will inspect through an assistant.</p>
<p>Once data is returned to your assistant, its provider handles it under that provider's own terms and privacy
policy. APIContext does not control how an assistant provider stores or uses conversations.</p>

<h2>What the server does not see</h2>
<p>The server receives only the tool calls your assistant makes, with their inputs. It does not receive or store your
conversations with the assistant.</p>

<h2>Logs</h2>
<p>For operations and security, the server writes logs of tool and workflow activity: the tool and step, the APIContext
API operation, its HTTP status, timing, your project and app registration identifiers, and error codes. Logs never
contain your tokens, passwords, or the bodies or headers of requests and responses.</p>

<h2>Disconnecting</h2>
<p>Remove the APIContext connector in your assistant to stop it using the connection. The stored connection then
expires 30 days after its last use. To have it deleted sooner, or for any other privacy question or request,
<a href="${SUPPORT_URL}">contact support</a>.</p>
</body></html>`;
}
