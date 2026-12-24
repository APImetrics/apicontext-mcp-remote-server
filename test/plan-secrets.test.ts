import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerWorkflowTools } from "../src/mcp/workflowTools";
import { applyPlan } from "../src/apply/executor";
import { sanitizeDetail } from "../src/arazzo/errors";
import { executeWorkflow } from "../src/arazzo/executor";
import { redactText } from "../src/arazzo/redaction";
import { summarizeFailures } from "../src/arazzo/transforms/failures";
import { findResources } from "../src/arazzo/transforms/findResources";
import { publicUrl } from "../src/arazzo/transforms/inventoryExposure";
import type { ConfigurationPlan } from "../src/arazzo/transforms/planner/types";
import { summarizeResultDetail } from "../src/arazzo/transforms/resultDetail";
import { summarizeRunOutcome } from "../src/arazzo/transforms/runOutcome";
import type { ExecutionContext, Manifest, OperationInvoker } from "../src/arazzo/types";
import manifestJson from "../src/generated/manifest.json";

/** An existing monitor that differs from the desired state, so the plan holds `before`, update and restore bodies. */
const EXISTING = {
  id: "old",
  meta: { monitor_type: "api", name: "[fr_fr] Example — Home (HTTP)", tags: ["standard_headers"], project_id: "p1", last_update: "2026-09-01" },
  request: {
    method: "GET",
    url: "https://u:USER_CANARY@ex.com/fr?api_key=QUERY_CANARY",
    headers: [{ key: "Authorization", value: "Bearer HEADER_CANARY" }, { key: "X-Custom", value: "CUSTOM_CANARY" }],
  },
};

const api: OperationInvoker = {
  invoke: async (req) => {
    const meta = { project_id: "p1", next_cursor: null, more: false };
    switch (req.operationId) {
      case "list-monitors":
        return { status: 200, body: { data: [EXISTING], meta } };
      case "list-workflows":
        return { status: 200, body: { results: [], meta } };
      case "list-schedules":
        return { status: 200, body: { data: [], meta } };
      default:
        return {
          status: 200,
          body: { agents: { a: { agent: { country: "FR" }, agent_type: "api" }, w: { agent: { country: "FR" }, agent_type: "www" } }, regions: [] },
        };
    }
  },
};

describe("monitoring plan secret boundary", () => {
  it("does not return an existing monitor's header values or URL credentials", async () => {
    const server = new McpServer({ name: "test", version: "0.0.0" });
    registerWorkflowTools(server, { getProjectId: () => "p1" }, api);
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    await server.connect(serverT);
    const client = new Client({ name: "test-client", version: "0.0.0" });
    await client.connect(clientT);

    const result = await client.callTool({
      name: "brand_market_monitoring_setup",
      arguments: { brand: "Example", markets: [{ key: "fr_fr", name: "France", region: "Country:FR", journeys: [{ key: "home", label: "Home", url: "https://ex.com/fr-new" }] }] },
    });
    expect(result.isError).not.toBe(true);
    expect(JSON.stringify(result)).toContain("update_http_fr_fr_home");
    expect([...new Set(JSON.stringify(result).match(/[A-Z]+_CANARY/g))]).toEqual([]);
  });
});

// ── Apply and rollback keep what the plan no longer shows ──────────────────

const manifest = manifestJson as unknown as Manifest;
const planWorkflow = manifest.workflows.find((w) => w.workflowId === "brand_market_monitoring_setup")!;
const DESIRED = { brand: "Example", markets: [{ key: "fr_fr", name: "France", region: "Country:FR", journeys: [{ key: "home", label: "Home", url: "https://ex.com/fr-new" }] }] };
const ctx = (): ExecutionContext => ({ executionId: "x", projectId: "p1", now: () => new Date("2026-09-25T10:00:00Z"), logger: { log: () => {} } });

/** One existing HTTP monitor with credentials; records what apply sends for it. */
function statefulApi(failSchedules = false) {
  const monitor: any = structuredClone(EXISTING);
  monitor.request.url = "https://ex.com/fr?api_key=QUERY_CANARY";
  const writes: any[] = [];
  let n = 0;
  const invoker: OperationInvoker = {
    invoke: async (req) => {
      if (req.operationId === "list-monitors") {
        return { status: 200, body: { data: [structuredClone(monitor)], meta: { project_id: "p1", next_cursor: null, more: false } } };
      }
      if (req.operationId.startsWith("list-")) return api.invoke(req);
      if (req.operationId === "update-call") {
        writes.push(structuredClone(req.body));
        return { status: 200, body: { id: "old" } };
      }
      // The read-back still shows the stored URL, so verification reports a mismatch.
      if (req.operationId === "get-call") return { status: 200, body: structuredClone(monitor) };
      if (failSchedules && req.operationId === "create-schedule") return { status: 500, body: { request: { headers: [{ key: "X-Custom", value: "CUSTOM_CANARY" }] } } };
      const id = `n${++n}`;
      return { status: 200, body: req.method === "GET" ? {} : { id, meta: { id } } };
    },
  };
  return { monitor, writes, invoker };
}

async function reviewedHash(invoker: OperationInvoker) {
  const env = await executeWorkflow(planWorkflow, manifest.specVersion, DESIRED, invoker, ctx());
  return (env.data.configurationPlan as ConfigurationPlan).planHash;
}

const run = (planHash: string, invoker: OperationInvoker) =>
  applyPlan(DESIRED, { planHash, mode: "apply", rollbackOnFailure: true, applyUpdates: true }, invoker, ctx(), { planWorkflow, specVersion: manifest.specVersion });

describe("apply with a redacted plan", () => {
  it("sends the current header values on update, and returns none of them", async () => {
    const f = statefulApi();
    const env = await run(await reviewedHash(f.invoker), f.invoker);
    expect(f.writes[0].request.headers).toEqual([...EXISTING.request.headers, { key: "X-APIContext-Agent", value: "true" }]);
    expect(env.error?.code).toBe("VERIFICATION_FAILED");
    expect(JSON.stringify(env)).not.toMatch(/CANARY/);
  });

  it("restores the original headers and URL when a later step fails", async () => {
    const f = statefulApi(true);
    const env = await run(await reviewedHash(f.invoker), f.invoker);
    expect((env.data as any).compensation.complete).toBe(true);
    expect(f.writes.at(-1).request).toMatchObject({ url: "https://ex.com/fr?api_key=QUERY_CANARY", headers: EXISTING.request.headers });
    expect(JSON.stringify(env)).not.toMatch(/CANARY/);
  });

  it.each([
    ["its last_update moved", (m: any) => { m.request.headers[0].value = "Bearer ROTATED"; m.meta.last_update = "2026-09-02"; }],
    ["a header was added", (m: any) => { m.request.headers.push({ key: "X-New", value: "1" }); }],
    ["its tags changed", (m: any) => { m.meta.tags.push("mine"); }],
  ])("refuses without writing when the monitor changed after review: %s", async (_, change) => {
    const f = statefulApi();
    const hash = await reviewedHash(f.invoker);
    change(f.monitor);
    const env = await run(hash, f.invoker);
    expect(env.error?.code).toBe("PLAN_HASH_MISMATCH");
    expect(f.writes).toEqual([]);
  });

  it("never writes a stale header value, even if nothing marks the change", async () => {
    const f = statefulApi();
    const hash = await reviewedHash(f.invoker);
    f.monitor.request.headers[0].value = "Bearer ROTATED";
    await run(hash, f.invoker);
    expect(f.writes[0].request.headers[0]).toEqual({ key: "Authorization", value: "Bearer ROTATED" });
  });
});

// ── URL paths and free text ────────────────────────────────────────────────

describe("secrets in URL paths and text", () => {
  const SECRET = "abcDEF123456ghiJKL789012";

  it.each([
    `https://hooks.slack.com/services/T000/B000/${SECRET}`,
    "https://hooks.zapier.com/hooks/catch/123/shortkey",
    "https://discord.com/api/webhooks/123456/AbCdEfGhIj",
    "https://api.telegram.org/bot123456:AAHshortsecret/getMe",
    `https://ex.com/download/${SECRET}/file`,
  ])("redacts the credential in %s", (url) => {
    for (const out of [publicUrl(url)!, redactText(`failed for ${url} today`)]) {
      expect(out).toContain("redacted");
      expect(out).not.toMatch(/abcDEF|shortkey|AbCdEf|AAHshort/);
    }
  });

  it("leaves ordinary paths alone", () => {
    for (const url of ["https://ex.com/api/v2/users/1234", "https://ex.com/fr/product-listing-2026-summer", "https://ex.com/r/3f2b8c1e-9d4a-4e7b-8a21-5c6d7e8f9a0b"]) {
      expect(publicUrl(url)).toBe(url);
    }
  });

  it("result_detail hides the agent's own header values and secrets in messages", () => {
    const d = summarizeResultDetail({
      result: {
        meta: { result: "failed https://ex.com/a?key=TEXT_CANARY", url: `https://ex.com/webhook/${SECRET}` },
        messages: [`GET https://ex.com/webhook/${SECRET}`],
        log_messages: [
          `> GET /webhook/${SECRET}?k=Q_CANARY HTTP/1.1\r\nHost: ex.com`,
          "> X-Custom: LOG_CANARY",
          "[HTTP/2] [1] [x-custom: H2_CANARY]",
          `[HTTP/2] [1] [:path: /webhook/${SECRET}]`,
        ],
      },
    });
    expect(JSON.stringify(d)).not.toMatch(/CANARY|abcDEF/);
    expect(d.log).toContain("> X-Custom: [redacted]");
    expect(d.log).toContain("> GET /webhook/redacted HTTP/1.1");
  });

  it("result_detail treats every later line of a sent entry as sent", () => {
    const d = summarizeResultDetail({
      result: {
        log_messages: [
          "> GET / HTTP/1.1\r\nHost: ex.com\r\nX-Custom: MULTI_CANARY\r\nX.Dotted: DOT_CANARY\r\n FOLDED_CANARY\r\n",
          "< HTTP/1.1 200 OK\r\nServer: nginx",
        ],
      },
    });
    expect(JSON.stringify(d)).not.toMatch(/CANARY/);
    expect(d.log).toEqual([
      "> GET / HTTP/1.1",
      "> Host: ex.com",
      "> X-Custom: [redacted]",
      "> X.Dotted: [redacted]",
      "> [redacted]",
      "< HTTP/1.1 200 OK",
      "< Server: [redacted]",
    ]);
  });

  it("error detail treats strings under headers as header lines", () => {
    for (const headers of [["X-Custom: LINE_CANARY", "BARE_CANARY"], "X-Custom: LINE_CANARY\r\nX-Other: OTHER_CANARY"]) {
      const detail = sanitizeDetail({ request: { headers } })!;
      expect(detail).toContain("X-Custom: [redacted]");
      expect(detail).not.toContain("CANARY");
    }
    const multi = sanitizeDetail({ request: { headers: "X-Custom: LINE_CANARY\r\nX-Other: OTHER_CANARY" } })!;
    expect(multi).toContain("X-Other: [redacted]");
    expect(multi).not.toContain("CANARY");
  });

  it("the plan does not write a redacted path back over a monitor URL", async () => {
    const stored = `https://ex.com/webhook/${SECRET}`;
    const journeys = [{ key: "home", label: "Home", url: publicUrl(stored)! }];
    const desired = { ...DESIRED, markets: [{ ...DESIRED.markets[0], journeys }] };
    for (const name of [EXISTING.meta.name, "another name"]) {
      const monitor = { ...EXISTING, meta: { ...EXISTING.meta, name }, request: { ...EXISTING.request, url: stored } };
      const invoker: OperationInvoker = {
        invoke: async (req) =>
          req.operationId === "list-monitors"
            ? { status: 200, body: { data: [monitor], meta: { project_id: "p1", next_cursor: null, more: false } } }
            : api.invoke(req),
      };
      const env = await executeWorkflow(planWorkflow, manifest.specVersion, desired, invoker, ctx());
      const plan = env.data.configurationPlan as ConfigurationPlan;
      expect(plan.actions.find((a) => a.actionId === "conflict_http_fr_fr_home")?.reason).toMatch(/full URL/);
    }
  });

  it("run outcomes and failure groups scrub the result message", () => {
    const result = "failed https://ex.com/a?key=TEXT_CANARY";
    expect(summarizeRunOutcome({ resultId: "r", meta: { result } }).result).not.toContain("CANARY");
    expect(summarizeFailures({ failures: [{ id: "f", meta: { call_id: "c", result } }], warnings: [] }).monitors[0].topResult).not.toContain("CANARY");
  });

  it("error detail keeps header names and drops their values", () => {
    for (const headers of [[{ key: "X-Custom", value: "PAIR_CANARY" }], { "X-Custom": "MAP_CANARY" }]) {
      const detail = sanitizeDetail({ request: { headers } })!;
      expect(detail).toContain("X-Custom");
      expect(detail).not.toContain("CANARY");
    }
  });

  it("error detail hides scalars under headers and parameters at any depth", () => {
    for (const body of [{ headers: { "X-Custom": ["VALCANARY"] } }, { headers: [["X-Custom", "VALCANARY"]] }, { parameters: ["VALCANARY"] }]) {
      expect(sanitizeDetail(body)!).not.toContain("VALCANARY");
    }
    const pair = sanitizeDetail({ headers: [{ key: "X-Custom", value: "a", extra: "VALCANARY" }] })!;
    expect(pair).toContain("X-Custom");
    expect(pair).not.toContain("VALCANARY");
  });

  it("error detail hides validation error input and ctx", () => {
    const detail = sanitizeDetail({ detail: [{ loc: ["body", "request", "headers", 0, "value"], msg: "bad", input: "VALCANARY", ctx: { v: "CTXCANARY" } }] })!;
    expect(detail).toContain("bad");
    expect(detail).not.toMatch(/CANARY/);
  });

  it("result_detail redacts relative request paths in messages", () => {
    const d = summarizeResultDetail({
      result: {
        meta: { url: `https://ex.com/webhook/${SECRET}` },
        messages: [`Calling GET /webhook/${SECRET}`],
        fatal_messages: [`Calling GET /webhook/${SECRET}`],
      },
    });
    expect(d.messages).toEqual(["Calling GET /webhook/redacted"]);
    expect(d.fatalMessages).toEqual(["Calling GET /webhook/redacted"]);
  });

  it("result_detail hides response header values and bodies in received entries", () => {
    const log = (entry: string) => summarizeResultDetail({ result: { log_messages: [entry] } }).log;
    expect(log("< HTTP/1.1 200 OK\r\nSet-Cookie: a=b\r\nX-Session-Id: SESSIONVAL\r\n\r\n{\"user\":\"bob\"}")).toEqual([]);
    expect(log("Server certificate:\n subject: CN=ex.com\n-----BEGIN CERTIFICATE-----\nMIIBabc=\n-----END CERTIFICATE-----")).toEqual([]);
    expect(JSON.stringify(log("< HTTP/1.1 200 OK\r\nX-Session-Id: SESSIONVAL\r\n\r\nBODYVAL"))).not.toMatch(/SESSIONVAL|BODYVAL/);
  });

  it("result_detail hides values in every sent header shape", () => {
    for (const entry of ["[HTTP/2] [1] [x.dotted: A_CANARY]", "h2h3 [x-custom: B_CANARY]", "GET / HTTP/1.1\r\nHost: ex.com\r\nX-Custom: C_CANARY", "* h2h3 [x-custom: D_CANARY]", "* h2 [x-custom: E_CANARY]"]) {
      expect(JSON.stringify(summarizeResultDetail({ result: { log_messages: [entry] } }).log)).not.toContain("CANARY");
    }
  });

  it("result_detail applies the hooks host rule to paths in the log", () => {
    const d = summarizeResultDetail({
      result: {
        meta: {
          url: "https://hooks.ex.com/services/deploy/shortkey",
          log_messages: ["> GET /services/deploy/shortkey HTTP/1.1", "[HTTP/2] [1] [:path: /services/deploy/shortkey]"],
        },
      },
    });
    expect(JSON.stringify(d)).not.toMatch(/shortkey|deploy/);
  });

  it("the plan conflicts on a shown URL with a query instead of updating the stored monitor", async () => {
    const stored = `https://ex.com/webhook/${SECRET}`;
    const monitor = { ...EXISTING, request: { ...EXISTING.request, url: stored } };
    const invoker: OperationInvoker = {
      invoke: async (req) =>
        req.operationId === "list-monitors"
          ? { status: 200, body: { data: [monitor], meta: { project_id: "p1", next_cursor: null, more: false } } }
          : api.invoke(req),
    };
    const desired = { ...DESIRED, markets: [{ ...DESIRED.markets[0], journeys: [{ key: "home", label: "Home", url: "https://ex.com/webhook/redacted?lang=fr" }] }] };
    const env = await executeWorkflow(planWorkflow, manifest.specVersion, desired, invoker, ctx());
    const plan = env.data.configurationPlan as ConfigurationPlan;
    expect(plan.actions.find((a) => a.actionId === "conflict_http_fr_fr_home")?.reason).toMatch(/redacted path segment/);
    expect(plan.actions.some((a) => a.disposition === "update")).toBe(false);
  });

  it("the plan conflicts instead of creating a monitor on a shown URL", async () => {
    const mcp = { id: "m1", meta: { monitor_type: "mcp", name: "MCP tool", tags: [], project_id: "p1" }, setup: { url: "https://ex.com/webhook/redacted" } };
    const invoker: OperationInvoker = {
      invoke: async (req) =>
        req.operationId === "list-monitors"
          ? { status: 200, body: { data: [mcp], meta: { project_id: "p1", next_cursor: null, more: false } } }
          : api.invoke(req),
    };
    const desired = { ...DESIRED, markets: [{ ...DESIRED.markets[0], journeys: [{ key: "home", label: "Home", url: "https://ex.com/webhook/redacted" }] }] };
    const env = await executeWorkflow(planWorkflow, manifest.specVersion, desired, invoker, ctx());
    const plan = env.data.configurationPlan as ConfigurationPlan;
    expect(plan.actions.find((a) => a.actionId === "conflict_http_fr_fr_home")?.disposition).toBe("conflict");
    expect(plan.actions.some((a) => a.disposition === "create")).toBe(false);
  });

  it("result_detail drops certificate entries that carry curl's * marker or a PEM block", () => {
    const log = (entry: string) => summarizeResultDetail({ result: { log_messages: [entry] } }).log;
    expect(log("* Server certificate:\n-----BEGIN CERTIFICATE-----\nPEMCANARY")).toEqual([]);
    expect(log("* Connected\n* Server certificate:\n-----BEGIN CERTIFICATE-----\nPEMCANARY")).toEqual(["* Connected"]);
    expect(log("*  subject: CN=CN_CANARY")).toEqual([]);
  });

  it("result_detail hides received header values that start partway through an entry", () => {
    const log = (entry: string) => summarizeResultDetail({ result: { log_messages: [entry] } }).log;
    expect(log("* Connected\n< X-Session-Id: A_CANARY")).toEqual(["* Connected", "< X-Session-Id: [redacted]"]);
    expect(log("> GET / HTTP/1.1\n< X-Session-Id: B_CANARY\n\nC_CANARY")).toEqual(["> GET / HTTP/1.1", "< X-Session-Id: [redacted]"]);
    expect(log("HTTP/1.1 200 OK\r\nX-Session-Id: D_CANARY\r\n\r\nE_CANARY")).toEqual(["HTTP/1.1 200 OK", "< X-Session-Id: [redacted]"]);
  });

  it("result_detail keeps the connection error that shares an entry with a response or certificate", () => {
    const log = (entry: string) => summarizeResultDetail({ result: { log_messages: [entry] } }).log;
    expect(log("* Connected\n< HTTP/1.1 200 OK\n* Recv failure: Connection reset by peer")).toEqual(["* Connected", "< HTTP/1.1 200 OK", "* Recv failure: Connection reset by peer"]);
    expect(log("* Server certificate:\n*  subject: CN=CN_CANARY\n* SSL certificate problem: certificate has expired")).toEqual(["* SSL certificate problem: certificate has expired"]);
  });

  it("result_detail hides headers after a request line partway through an entry", () => {
    const d = summarizeResultDetail({ result: { log_messages: [`* Connected\nGET /webhook/${SECRET} HTTP/1.1\nX-Session-Id: H_CANARY`] } });
    expect(d.log).toEqual(["* Connected", "> GET /webhook/redacted HTTP/1.1", "> X-Session-Id: [redacted]"]);
  });

  it("result_detail redacts method paths in log lines and the result text", () => {
    const d = summarizeResultDetail({ result: { meta: { result: `Calling GET /webhook/${SECRET}` }, log_messages: [`Calling GET /webhook/${SECRET}`] } });
    expect(d.log).toEqual(["Calling GET /webhook/redacted"]);
    expect(d.result).toBe("Calling GET /webhook/redacted");
  });

  it("result_detail keeps sent and response state across curl's own lines", () => {
    const log = (entry: string) => JSON.stringify(summarizeResultDetail({ result: { log_messages: [entry] } }).log);
    expect(log("< HTTP/1.1 200 OK\r\n* note\r\nX-Session-Id: A_CANARY\r\n\r\nB_CANARY")).not.toContain("CANARY");
    expect(log("> POST /x HTTP/1.1\r\n* note\r\nX-Custom: C_CANARY\r\n\r\n<a>\r\n* x\r\nD_CANARY")).not.toContain("CANARY");
    expect(log("CONNECT ex.com:443 HTTP/1.1\r\nX-Custom: E_CANARY")).not.toContain("CANARY");
    expect(log("Request failed:\n<urlopen error Name or service not known>")).toContain("Name or service not known");
  });

  it("result_detail drops PEM lines sent one per entry, and keeps the error after a cut-off block", () => {
    const d = summarizeResultDetail({
      result: {
        log_messages: ["-----BEGIN CERTIFICATE-----\n", "MIIBabc+/=\n", "-----END CERTIFICATE-----\n", "*  common name: CN_CANARY (matched)",
          "* Server certificate:\n-----BEGIN CERTIFICATE-----\nMIIB\n* SSL certificate problem: certificate has expired"],
      },
    });
    expect(d.log).toEqual(["* SSL certificate problem: certificate has expired"]);
  });

  it("result_detail keeps a connection failure after a response or request partway through an entry", () => {
    const log = (entry: string) => summarizeResultDetail({ result: { log_messages: [entry] } }).log;
    expect(log("* Connected\n< HTTP/1.1 200 OK\n\nBODY_CANARY\n* Recv failure: Connection reset by peer")).toEqual(["* Connected", "< HTTP/1.1 200 OK", "* Recv failure: Connection reset by peer"]);
    expect(log("Connected to proxy\nCONNECT ex.com:443 HTTP/1.1\nRecv failure: Connection reset by peer")).toContain("Recv failure: Connection reset by peer");
    expect(JSON.stringify(log("< HTTP/1.1 200 OK\n< \n{\n* internal-note BODY_CANARY\n}"))).not.toContain("CANARY");
    expect(log("unable to load cert: expected -----BEGIN CERTIFICATE-----")).toHaveLength(1);
  });

  it("result_detail keeps curl error lines and the exchange after a redirect", () => {
    const log = (entry: string) => summarizeResultDetail({ result: { log_messages: [entry] } }).log;
    expect(log("* Connected\n> GET /a HTTP/1.1\ncurl: (56) Recv failure: Connection reset by peer")).toContain("curl: (56) Recv failure: Connection reset by peer");
    const d = log("* Connected\n> GET /a HTTP/1.1\n< HTTP/1.1 301 Moved\n< Location: /b\n\nBODY_CANARY\n* Issue another request\n> GET /b HTTP/1.1\n< HTTP/1.1 502 Bad Gateway\n* Failed to connect");
    expect(d).toContain("< HTTP/1.1 502 Bad Gateway");
    expect(d).toContain("* Failed to connect");
    expect(JSON.stringify(d)).not.toContain("CANARY");
  });

  it("result_detail treats an absolute-form request line as sent", () => {
    const d = summarizeResultDetail({ result: { log_messages: [`GET https://ex.com/webhook/${SECRET}?k=Q_CANARY HTTP/1.1\r\nX-Custom: H_CANARY`] } });
    expect(d.log).toEqual(["> GET https://ex.com/webhook/redacted HTTP/1.1", "> X-Custom: [redacted]"]);
  });

  it("result_detail redacts message paths after a lowercase method or in quotes", () => {
    const d = summarizeResultDetail({ result: { messages: [`Calling get /webhook/${SECRET}`, `GET "/webhook/${SECRET}"`] } });
    expect(d.messages).toEqual(["Calling get /webhook/redacted", 'GET "/webhook/redacted"']);
  });

  it("the plan conflicts on a percent-encoded redacted path segment", async () => {
    const desired = { ...DESIRED, markets: [{ ...DESIRED.markets[0], journeys: [{ key: "home", label: "Home", url: "https://ex.com/webhook/%72edacted" }] }] };
    const env = await executeWorkflow(planWorkflow, manifest.specVersion, desired, api, ctx());
    const plan = env.data.configurationPlan as ConfigurationPlan;
    expect(plan.actions.find((a) => a.actionId === "conflict_http_fr_fr_home")?.reason).toMatch(/redacted path segment/);
  });

  it("find_resources matches the shown form of a stored URL", () => {
    const stored = "https://ex.com/fr/keys/house-keys";
    const monitors = [{ id: "m1", meta: { monitor_type: "api", name: "Home", tags: [] }, request: { url: stored, method: "GET" } }];
    for (const filter of [stored, publicUrl(stored)!]) {
      const r = findResources({ monitors, workflows: [], schedules: [], filters: { url: filter } });
      expect(r.total).toBe(1);
      expect(r.matches[0].url).toBe("https://ex.com/fr/keys/redacted");
    }
  });
});
