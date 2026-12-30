import { describe, expect, it } from "vitest";
import { Validator } from "@cfworker/json-schema";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerWorkflowTools } from "../src/mcp/workflowTools";
import { registerDiscoveryTools } from "../src/mcp/discoveryTools";
import { registerApplyTools } from "../src/mcp/applyTools";
import type { OperationInvoker, OperationRequest } from "../src/arazzo/types";
import { TransportError } from "../src/arazzo/errors";

/**
 * Drives the real MCP SDK over an in-memory transport so tool descriptions,
 * schemas, annotations, and output-schema validation are exercised exactly as
 * a client would see them. The API is faked at the OperationInvoker boundary.
 */
async function connect(projectId: string | undefined, invoker: OperationInvoker) {
  const server = new McpServer({ name: "test", version: "0.0.0" });
  registerWorkflowTools(server, { getProjectId: () => projectId }, invoker);
  registerApplyTools(server, { getProjectId: () => projectId }, invoker);
  registerDiscoveryTools(server);
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await server.connect(serverT);
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await client.connect(clientT);
  return client;
}

const perf = (metrics: Record<string, unknown>) => ({
  results: [
    { key: { monitor_id: "m1", location_id: "fr-api-1" }, sample_count: 96, pass_count: 95, top_location_id: "fr-api-1", metrics },
    { key: { monitor_id: "m1", location_id: "de-api-1" }, sample_count: 90, pass_count: 90, top_location_id: "de-api-1", metrics },
  ],
  meta: { from: "a", to: "b" },
});

/** A fake APIContext: two pages of monitors, and fixed responses for everything else. */
const fakeApi = (calls: OperationRequest[] = []): OperationInvoker => ({
  invoke: async (req) => {
    calls.push(req);
    const polls = calls.filter((c) => c.operationId === "get-result").length;
    const meta = (next: string | null) => ({ project_id: "p1", next_cursor: next, more: Boolean(next) });
    switch (req.operationId) {
      case "get-monitor":
        return { status: 200, body: { id: "m1", name: "Checkout API" } };
      case "list-monitors":
        return req.query.cursor
          ? { status: 200, body: { data: [{ id: "m2", meta: { monitor_type: "www", name: "Home (browser)" }, setup: { url: "https://ex.com" } }], meta: meta(null) } }
          : { status: 200, body: { data: [{ id: "m1", meta: { monitor_type: "api", name: "Checkout API" }, request: { url: "https://ex.com/api", method: "GET" } }], meta: meta("c2") } };
      case "list-workflows":
        return { status: 200, body: { results: [], meta: meta(null) } };
      case "list-schedules":
        return { status: 200, body: { data: [], meta: meta(null) } };
      case "list-agents-for-project":
        return {
          status: 200,
          body: {
            agents: {
              "fr-api-1": { agent: { country: "FR" }, agent_type: "api" },
              "fr-www-1": { agent: { country: "FR" }, agent_type: "www" },
              "de-api-1": { agent: { country: "DE" }, agent_type: "api" },
            },
            regions: [],
          },
        };
      case "query-api-performance":
      case "query-api-monitor-performance":
        return { status: 200, body: perf({ total: { sample_count: 96, p50: 210, mean: 230 } }) };
      case "query-browser-performance":
        return { status: 200, body: perf({ lcp: { sample_count: 96, p50: 1800 } }) };
      case "list-results": {
        const cat = req.query.result_category;
        const item = (id: string, http: number) => ({
          id,
          meta: { call_id: "m1", location_id: "fr-api-1", start_time: "2026-10-10T07:50:00Z", result_category: cat, result: "HTTP 503", url: "https://ex.com/api", domain: "ex.com", http_code: http },
          timing: { total: 1200 },
        });
        return cat === "FAIL"
          ? req.query.cursor
            ? { status: 200, body: { results: [item("f2", 503)], meta: { next_cursor: null, more: false, project_id: "p1" } } }
            : { status: 200, body: { results: [item("f1", 503)], meta: { next_cursor: "c2", more: true, project_id: "p1" } } }
          : { status: 200, body: { results: [item("w1", 200)], meta: { next_cursor: null, more: false, project_id: "p1" } } };
      }
      case "run-monitor":
        return { status: 200, body: { call_id: "m1", location_id: req.body && (req.body as any).location_id ? (req.body as any).location_id : "fr-api-1", result_id: "r1" } };
      case "get-result":
        if (req.query.mode === "full") {
          return {
            status: 200,
            body: {
              id: "r1",
              meta: { result: "HTTP 503", result_category: "FAIL", call_id: "m1", call_name: "Checkout API", location_id: "fr-api-1", agent_type: "api", start_time: "2026-10-10T07:50:00Z", http_code: 503, url: "https://ex.com/api" },
              timing: { dns: 10, tcp: 20, handshake: 30, upload: 1, processing: 1100, download: 5, total: 1166 },
              messages: [{ message: "Upstream returned 503" }, { message: "Authorization: Bearer SUPERSECRET" }],
              request: { headers: { Authorization: "Bearer SUPERSECRET" }, body: "card=4111111111111111" },
              response: { body: "<html>customer data</html>", headers: { "set-cookie": "sid=SECRETCOOKIE" } },
            },
          };
        }
        // Not ready for the first two polls, then complete.
        return polls < 3
          ? { status: 404, body: {} }
          : { status: 200, body: { id: "r1", meta: { result: "OK", result_category: "PASS", agent_type: "api", call_name: "Checkout API", location_id: "fr-api-1", start_time: "2026-09-25T10:00:00Z" } } };
      default:
        return { status: 404, body: { message: `unexpected ${req.operationId}` } };
    }
  },
});

const WINDOW = { from: "2026-09-23T00:00:00Z", to: "2026-09-24T00:00:00Z" };

describe("project inventory secret boundary", () => {
  it("does not return monitor request credentials in the MCP response", async () => {
    const base = fakeApi();
    const client = await connect("p1", { invoke: async (req) => {
      const result = await base.invoke(req);
      if (req.operationId === "list-monitors" && !req.query.cursor) {
        const body = result.body as any;
        body.data[0].request.headers = [{ key: "Authorization", value: "Bearer INVENTORY_CANARY" }];
        body.data[0].request.body = "BODY_CANARY";
        body.data[0].request.url = "https://ex.com/api?token=QUERY_CANARY";
      }
      return result;
    } });
    const result = await client.callTool({ name: "project_inventory", arguments: {} });
    expect(result.isError).not.toBe(true);
    expect(JSON.stringify(result)).not.toMatch(/INVENTORY_CANARY|BODY_CANARY|QUERY_CANARY/);
    expect((result.structuredContent as any).data.monitors[0].request.url).toBe("https://ex.com/api");
  });
});

describe("monitor health secret boundary", () => {
  it("does not return monitor request credentials in the MCP response", async () => {
    const base = fakeApi();
    const client = await connect("p1", { invoke: async (req) => {
      const result = await base.invoke(req);
      if (req.operationId === "get-monitor") {
        (result.body as any).request = { headers: [{ key: "Authorization", value: "Bearer MONITOR_CANARY" }], body: "BODY_CANARY" };
      }
      return result;
    } });
    const result = await client.callTool({ name: "monitor_health", arguments: { monitorId: "m1", ...WINDOW } });
    expect(result.isError).not.toBe(true);
    expect(JSON.stringify(result)).not.toMatch(/MONITOR_CANARY|BODY_CANARY/);
    expect((result.structuredContent as any).data.monitor).toMatchObject({ id: "m1", name: "Checkout API" });
  });
});

describe("credential boundary across other responses", () => {
  const patched = (patch: (req: OperationRequest, res: any) => any): OperationInvoker => {
    const base = fakeApi();
    return { invoke: async (req) => patch(req, await base.invoke(req)) };
  };

  it("find_monitoring_resources strips URL userinfo, query and fragment", async () => {
    const client = await connect("p1", patched((req, res) => {
      if (req.operationId === "list-monitors" && !req.query.cursor) {
        res.body.data[0].request.url = "https://u:PW_CANARY@ex.com/api?api_key=QUERY_CANARY#FRAG_CANARY";
      }
      return res;
    }));
    const result = await client.callTool({ name: "find_monitoring_resources", arguments: { query: "Checkout" } });
    expect(result.isError).not.toBe(true);
    expect(JSON.stringify(result)).not.toMatch(/CANARY/);
    expect((result.structuredContent as any).data.results.matches[0].url).toBe("https://ex.com/api");
  });

  it("recent_failures strips the query string from result URLs", async () => {
    const client = await connect("p1", patched((req, res) => {
      if (req.operationId === "list-results") for (const r of res.body.results) r.meta.url = "https://ex.com/api?token=RESULT_CANARY";
      return res;
    }));
    const result = await client.callTool({ name: "recent_failures", arguments: { ...WINDOW } });
    expect(result.isError).not.toBe(true);
    expect(JSON.stringify(result)).not.toMatch(/CANARY/);
    expect((result.structuredContent as any).data.failures.monitors[0].url).toBe("https://ex.com/api");
  });

  it("error detail redacts header pairs, bearer text and URL queries", async () => {
    for (const body of [
      { request: { url: "https://ex.com/a?sig=SIG_CANARY", headers: [{ key: "Authorization", value: "Bearer PAIR_CANARY" }] } },
      "upstream rejected Authorization: Bearer TEXT_CANARY",
    ]) {
      const client = await connect("p1", patched((req, res) => (req.operationId === "get-monitor" ? { status: 500, body } : res)));
      const result = await client.callTool({ name: "monitor_health", arguments: { monitorId: "m1", ...WINDOW } });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).not.toMatch(/CANARY/);
    }
  });

  it("a failed inventory page does not echo monitor credentials in the error", async () => {
    const client = await connect("p1", patched((req, res) =>
      req.operationId === "list-monitors" && req.query.cursor
        ? { status: 500, body: { data: [{ id: "m2", request: { headers: [{ name: "X-Api-Key", value: "PAGE_CANARY" }] } }] } }
        : res));
    const result = await client.callTool({ name: "project_inventory", arguments: {} });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toMatch(/CANARY/);
  });

  it("project_inventory does not return agent network addresses", async () => {
    const client = await connect("p1", patched((req, res) => {
      if (req.operationId === "list-agents-for-project") res.body.agents["fr-api-1"].meta = { id: "fr-api-1", remote_addr: "10.0.0.7_CANARY" };
      return res;
    }));
    const result = await client.callTool({ name: "project_inventory", arguments: {} });
    expect(result.isError).not.toBe(true);
    expect(JSON.stringify(result)).not.toMatch(/CANARY/);
    expect((result.structuredContent as any).data.agents.agents["fr-api-1"].meta).toEqual({ id: "fr-api-1" });
  });
});

const CALLS: Record<string, Record<string, unknown>> = {
  monitor_health: { monitorId: "m1", ...WINDOW },
  project_inventory: {},
  find_monitoring_resources: { query: "checkout" },
  run_and_collect: { monitorId: "m1", locationId: "fr-api-1" },
  recent_failures: { lastMinutes: 30 },
  result_detail: { resultId: "r1" },
  api_performance_overview: { ...WINDOW },
  browser_performance_overview: { ...WINDOW, locationIds: ["fr-www-1"] },
  regional_performance_evidence: { ...WINDOW, locationIds: ["fr-api-1", "de-api-1"], baselineLocationId: "fr-api-1" },
  brand_market_monitoring_setup: {
    brand: "Example",
    markets: [{ key: "fr_fr", name: "France", region: "Country:FR", journeys: [{ key: "home", label: "Home", url: "https://ex.com/fr" }] }],
  },
};

describe("MCP surface", () => {
  it("lists every workflow plus apply and discovery tools, with correct read-only flags", async () => {
    const client = await connect("p1", fakeApi());
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(
      [...Object.keys(CALLS), "apply_monitoring_plan", "describe_operation", "search_operations"].sort(),
    );
    expect(tools.map((t) => t.name)).not.toContain("call_operation");
    const writes = new Set(["run_and_collect", "apply_monitoring_plan"]);
    for (const t of tools) {
      expect(t.title, `${t.name} needs a title for directory listing`).toBeTruthy();
      expect(t.annotations?.readOnlyHint, t.name).toBe(!writes.has(t.name));
      expect(t.annotations?.destructiveHint ?? false, t.name).toBe(writes.has(t.name));
      if (Object.keys(CALLS).includes(t.name)) {
        expect(Object.keys(t.outputSchema!.properties!), t.name).toEqual(
          expect.arrayContaining(["status", "data", "summary", "warnings", "quality", "lineage", "execution", "artifacts"]),
        );
      }
    }
  });

  it("publishes the planner's nested desired-state schema", async () => {
    const client = await connect("p1", fakeApi());
    const { tools } = await client.listTools();
    const planner = tools.find((t) => t.name === "brand_market_monitoring_setup")!;
    expect(planner.description).toMatch(/does not configure monitoring/);
    const schema = planner.inputSchema as any;
    expect(schema.additionalProperties).toBe(false);
    expect(schema.required).toEqual(["brand", "markets"]);
    const journey = schema.properties.markets.items.properties.journeys.items;
    expect(journey.additionalProperties).toBe(false);
    expect(journey.properties.url.pattern).toBe("^https://[^\\s]+$");
    expect(schema.properties.markets.items.properties.region.pattern).toMatch(/Country/);
    expect(schema.properties.frequencies.properties.httpSeconds).toMatchObject({ default: 300, minimum: 60 });
    expect(schema.properties.consistency.properties.locationIds).toMatchObject({ uniqueItems: true, items: { type: "string" } });
  });

  it.each(Object.entries(CALLS))("runs %s and returns a schema-valid envelope", async (name, args) => {
    const client = await connect("p1", fakeApi());
    const res = await client.callTool({ name, arguments: args });
    const env = res.structuredContent as any;
    expect(res.isError, JSON.stringify(env?.error)).toBeFalsy();
    expect(env.status).toBe("ok");
    expect(env.lineage.projectId).toBe("p1");

    // Strict clients (the APImetrics MCP agent's fastmcp client) validate structuredContent against the
    // published outputSchema and fail the call on any mismatch, which the SDK's own client does not do.
    // Paginated steps add `page` to lineage.operations; the schema must declare it (DS-6196).
    const { tools } = await client.listTools();
    const outputSchema = tools.find((t) => t.name === name)!.outputSchema!;
    const { valid, errors } = new Validator(outputSchema as any, "7", false).validate(env);
    expect(errors.map((e) => `${e.instanceLocation}: ${e.error}`), name).toEqual([]);
    expect(valid).toBe(true);
  }, 15_000);

  it("plans from inventory calls only, merging paginated monitors", async () => {
    const calls: OperationRequest[] = [];
    const client = await connect("p1", fakeApi(calls));
    const res = await client.callTool({ name: "brand_market_monitoring_setup", arguments: CALLS.brand_market_monitoring_setup });
    const env = res.structuredContent as any;

    expect(calls.every((c) => c.method === "GET")).toBe(true);
    expect(calls.map((c) => c.operationId)).toEqual([
      "list-monitors",
      "list-monitors",
      "list-workflows",
      "list-schedules",
      "list-agents-for-project",
    ]);
    expect(env.lineage.operations.filter((o: any) => o.operationId === "list-monitors").map((o: any) => o.page)).toEqual([1, 2]);

    const plan = env.data.configurationPlan;
    expect(plan).toMatchObject({ planVersion: "1", projectId: "p1", status: "ready" });
    expect(plan.desiredState.frequencies).toEqual({ httpSeconds: 300, browserSeconds: 1800, workflowSeconds: 1800 });
    expect(plan.actions.filter((a: any) => a.disposition === "create")).toHaveLength(2 + 1 + 3);
    expect(env.summary).toMatch(/nothing has been configured/);
  });

  it("rejects unknown fields in the desired state (no credentials accepted)", async () => {
    const client = await connect("p1", fakeApi());
    const res = await client.callTool({
      name: "brand_market_monitoring_setup",
      arguments: { ...CALLS.brand_market_monitoring_setup, apiKey: "secret" },
    });
    expect(res.isError).toBe(true);
  });

  it("returns normalized regional evidence", async () => {
    const client = await connect("p1", fakeApi());
    const res = await client.callTool({ name: "regional_performance_evidence", arguments: CALLS.regional_performance_evidence });
    const ev = (res.structuredContent as any).data.evidence;
    expect(ev.baselineLocationId).toBe("fr-api-1");
    expect(ev.api.locations.map((l: any) => l.locationId)).toEqual(["fr-api-1", "de-api-1"]);
  });

  it("surfaces PROJECT_NOT_SELECTED as an MCP error result", async () => {
    const calls: OperationRequest[] = [];
    const client = await connect(undefined, fakeApi(calls));
    const res = await client.callTool({ name: "monitor_health", arguments: CALLS.monitor_health });
    expect(res.isError).toBe(true);
    expect((res.structuredContent as any).error.code).toBe("PROJECT_NOT_SELECTED");
    expect(calls).toHaveLength(0);
  });

  it("omits an absent optional locationIds from the query body", async () => {
    const calls: OperationRequest[] = [];
    const client = await connect("p1", fakeApi(calls));
    await client.callTool({ name: "api_performance_overview", arguments: WINDOW });
    expect(calls[0].body).toEqual({
      from: "2026-09-23T00:00:00.000Z",
      to: "2026-09-24T00:00:00.000Z",
      metrics: ["total", "dns", "connect", "tls", "ttfb", "response"],
      group_by: ["monitor", "location"],
    });
  });

  it("discovery tools find operations and flag which workflows use them", async () => {
    const client = await connect("p1", fakeApi());
    const search = await client.callTool({ name: "search_operations", arguments: { query: "monitor performance" } });
    const body = JSON.parse((search.content as any)[0].text);
    const hit = body.results.find((r: any) => r.operationId === "query-api-monitor-performance");
    expect(hit).toMatchObject({ readOnly: true, usedByWorkflows: ["monitor_health"] });

    const desc = await client.callTool({ name: "describe_operation", arguments: { operationId: "create-schedule" } });
    const op = JSON.parse((desc.content as any)[0].text);
    expect(op).toMatchObject({ method: "POST", path: "/api/3/schedules/", readOnly: false, usedByWorkflows: [] });
  });

  it("run_and_collect triggers the run, polls until the result exists, and summarizes it", async () => {
    const calls: OperationRequest[] = [];
    const client = await connect("p1", fakeApi(calls));
    const res = await client.callTool({ name: "run_and_collect", arguments: CALLS.run_and_collect });
    const env = res.structuredContent as any;
    expect(res.isError, JSON.stringify(env.error)).toBeFalsy();
    expect(calls.map((c) => c.operationId)).toEqual(["run-monitor", "get-result", "get-result", "get-result"]);
    expect(calls[0]).toMatchObject({ method: "POST", path: "/api/3/monitors/m1/run", body: { location_id: "fr-api-1", run_delay: 0 } });
    expect(calls[1].path).toBe("/api/2/results/r1/");
    expect(env.data.outcome).toMatchObject({ passed: true, category: "PASS", resultId: "r1", locationId: "fr-api-1" });
    expect(env.quality.retries).toBe(2);
    expect(env.lineage.sourceIds).toEqual({ monitorId: "m1", resultId: "r1" });
  }, 15_000);

  it("find_monitoring_resources returns ids with membership and refuses an empty filter", async () => {
    const client = await connect("p1", fakeApi());
    const res = await client.callTool({ name: "find_monitoring_resources", arguments: { query: "checkout" } });
    const results = (res.structuredContent as any).data.results;
    expect(results.matches).toEqual([
      expect.objectContaining({ id: "m1", kind: "api", name: "Checkout API", url: "https://ex.com/api", schedules: [], workflows: [] }),
    ]);
    const empty = await client.callTool({ name: "find_monitoring_resources", arguments: {} });
    expect(empty.isError).toBe(true);
    expect((empty.structuredContent as any).error.code).toBe("TRANSFORM_FAILED");
  });

  it("apply_monitoring_plan publishes the desired-state schema plus the gate fields", async () => {
    const client = await connect("p1", fakeApi());
    const { tools } = await client.listTools();
    const apply = tools.find((t) => t.name === "apply_monitoring_plan")!;
    const props = (apply.inputSchema as any).properties;
    expect(Object.keys(props)).toEqual(expect.arrayContaining(["brand", "markets", "planHash", "mode", "applyUpdates", "rollbackOnFailure"]));
    expect(props.planHash.pattern).toBe("^[0-9a-f]{64}$");
    expect(apply.description).toMatch(/refuses if it differs/);
    const res = await client.callTool({ name: "apply_monitoring_plan", arguments: { ...CALLS.brand_market_monitoring_setup, planHash: "0".repeat(64) } });
    expect(res.isError).toBe(true);
    expect((res.structuredContent as any).error.code).toBe("PLAN_HASH_MISMATCH");
  });

  it("accepts a relative window and records the resolved window in lineage", async () => {
    const calls: OperationRequest[] = [];
    const client = await connect("p1", fakeApi(calls));
    const res = await client.callTool({ name: "api_performance_overview", arguments: { lastMinutes: 30 } });
    const env = res.structuredContent as any;
    expect(res.isError, JSON.stringify(env.error)).toBeFalsy();
    const body = calls[0].body as any;
    expect(new Date(body.to).getTime() - new Date(body.from).getTime()).toBe(30 * 60_000);
    expect(env.lineage.sourceIds).toEqual({ windowFrom: body.from, windowTo: body.to });

    const neither = await client.callTool({ name: "api_performance_overview", arguments: {} });
    expect(neither.isError).toBe(true);
    expect((neither.structuredContent as any).error).toMatchObject({ code: "INVALID_INPUT" });
    expect((neither.structuredContent as any).error.message).toMatch(/lastMinutes/);

    const both = await client.callTool({ name: "api_performance_overview", arguments: { ...WINDOW, lastMinutes: 5 } });
    expect((both.structuredContent as any).error.message).toMatch(/not both/);
  });

  it("recent_failures groups paginated FAIL and WARNING results by monitor", async () => {
    const calls: OperationRequest[] = [];
    const client = await connect("p1", fakeApi(calls));
    const res = await client.callTool({ name: "recent_failures", arguments: {} });
    const env = res.structuredContent as any;
    expect(res.isError, JSON.stringify(env.error)).toBeFalsy();
    expect(calls.map((c) => c.query.result_category)).toEqual(["FAIL", "FAIL", "WARNING"]);
    expect(env.data.failures.window.minutes).toBe(60);
    expect(env.data.failures.totals).toEqual({ fail: 2, warning: 1, monitorsAffected: 1, locationsAffected: 1 });
    expect(env.data.failures.monitors[0]).toMatchObject({
      callId: "m1",
      failCount: 2,
      warningCount: 1,
      httpCodes: { "503": 2, "200": 1 },
      sampleResultIds: ["f1", "f2"],
      locations: [{ locationId: "fr-api-1", count: 3 }],
    });

    const noWarn = await client.callTool({ name: "recent_failures", arguments: { includeWarnings: false } });
    expect((noWarn.structuredContent as any).data.failures.totals.warning).toBe(0);
  });

  it("result_detail returns whitelisted evidence and never leaks bodies, headers or secrets", async () => {
    const client = await connect("p1", fakeApi());
    const res = await client.callTool({ name: "result_detail", arguments: { resultId: "r1" } });
    const env = res.structuredContent as any;
    expect(res.isError, JSON.stringify(env.error)).toBeFalsy();
    expect(env.data.detail).toMatchObject({
      resultId: "r1",
      passed: false,
      category: "FAIL",
      httpCode: 503,
      locationId: "fr-api-1",
      timingMs: { total: 1166, processing: 1100 },
      messages: ["Upstream returned 503"],
    });
    const text = JSON.stringify(res);
    for (const secret of ["SUPERSECRET", "SECRETCOOKIE", "4111111111111111", "customer data"]) expect(text).not.toContain(secret);
  });
});

describe("performance timelines", () => {
  // Long ids, as the API issues them, so the text limit is tested at a realistic width.
  const MONITOR_ID = `monitor-${"x".repeat(64)}`;
  const LOCATION_ID = "example-cloud-region-north-1-api";
  const THIRTY_DAYS = { from: "2026-03-01T00:00:00Z", to: "2026-03-31T00:00:00Z" };
  const THREE_DAYS = { from: "2026-03-01T00:00:00Z", to: "2026-03-04T00:00:00Z" };
  const day = (n: number) => new Date(Date.UTC(2026, 2, 1 + n)).toISOString();
  const metric = { sample_count: 96, mean: 1200.5, p50: 1100.4, p90: 2000, p95: 2500, p99: 3000 };
  const metrics = Object.fromEntries(["total", "dns", "connect", "tls", "ttfb", "response"].map((m) => [m, metric]));
  const bucket = (n: number, key: Record<string, string> = {}) => ({
    key: { interval_start: day(n), ...key },
    sample_count: 96,
    pass_count: 95,
    metrics,
  });

  const api = (results: unknown[], calls: OperationRequest[] = []): OperationInvoker => ({
    invoke: async (req) => {
      if (req.operationId === "get-monitor") return fakeApi().invoke(req);
      calls.push(req);
      return { status: 200, body: { results, meta: {} } };
    },
  });
  async function call(name: string, args: Record<string, unknown>, results: unknown[] = []) {
    const calls: OperationRequest[] = [];
    const client = await connect("proj", api(results, calls));
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as { text: string }[])[0].text;
    return { result, text, calls, data: (result.structuredContent as any)?.data };
  }
  const health = (args: Record<string, unknown>, results?: unknown[]) => call("monitor_health", { monitorId: "m1", ...args }, results);

  it("asks for connect and TLS, and sends no interval or grouping unless given", async () => {
    const mh = await health(WINDOW);
    expect(mh.calls[0].body).toEqual({
      from: "2026-09-23T00:00:00.000Z",
      to: "2026-09-24T00:00:00.000Z",
      metrics: ["total", "dns", "connect", "tls", "ttfb", "response"],
    });
    const overview = await call("api_performance_overview", WINDOW);
    expect((overview.calls[0].body as any).group_by).toEqual(["monitor", "location"]);
    expect(overview.calls[0].body).not.toHaveProperty("interval");
  });

  it("returns a row per day over 30 days, every one of them in the text", async () => {
    const { result, text, calls, data } = await health(
      { ...THIRTY_DAYS, interval: "P1D" },
      Array.from({ length: 30 }, (_, n) => bucket(n)),
    );
    expect(result.isError).toBeFalsy();
    expect(calls[0].body).toMatchObject({ interval: "P1D" });
    expect(data.performanceRows).toHaveLength(30);
    expect(data.performanceRows[29]).toMatchObject({ groupKey: { intervalStart: day(29) }, availability: 0.9896 });
    expect(text).toContain(`${day(0)} 96 0.9896 1100 1100 1100 1100 1100 1100`);
    expect(text).toContain(day(29));
    expect(text).not.toContain("truncated");
  });

  it("keeps the largest allowed result within the text limit", async () => {
    const rows = Array.from({ length: 80 }, (_, n) =>
      bucket(Math.floor(n / 2), { monitor_id: MONITOR_ID, location_id: n % 2 ? LOCATION_ID : `${LOCATION_ID}-b` }),
    );
    const { text, data } = await call("api_performance_overview", { ...THIRTY_DAYS, interval: "P1D" }, rows);
    expect(text).not.toContain("failed");
    expect(data.rows).toHaveLength(80);
    expect(text).toContain(`monitorId=${MONITOR_ID} on every row.`);
    expect(text).toContain(day(39));
    expect(text).not.toContain("truncated");
  });

  it("keeps the limit when the ids differ from row to row", async () => {
    const rows = Array.from({ length: 80 }, (_, n) =>
      bucket(Math.floor(n / 8), { monitor_id: `${MONITOR_ID}-${n % 4}`, location_id: n % 8 < 4 ? LOCATION_ID : `${LOCATION_ID}-b` }),
    );
    const { text, data } = await call("api_performance_overview", { ...THIRTY_DAYS, interval: "P1D" }, rows);
    expect(data.rows).toHaveLength(80);
    expect(text).toContain(day(9));
    expect(text).not.toContain("truncated");
  });

  it("prints a long split by location one line per row", async () => {
    const rows = Array.from({ length: 30 }, (_, n) => ({
      key: { location_id: `${LOCATION_ID}-${String(n).padStart(2, "0")}` },
      sample_count: 96,
      pass_count: 95,
      metrics,
    }));
    const { text, data } = await health({ ...THREE_DAYS, group_by: ["location"] }, rows);
    expect(data.performanceRows).toHaveLength(30);
    expect(text).toContain("Columns: locationId samples availability total");
    expect(text).toContain(`\n${LOCATION_ID}-29 96 0.9896 1100`);
    expect(text).not.toContain("Timeline");
    expect(text).not.toContain("truncated");
  });

  it("passes each grouping through", async () => {
    const byLocation = await health({ ...THREE_DAYS, interval: "P1D", group_by: ["interval", "location"] }, [
      bucket(0, { location_id: "a" }),
      bucket(0, { location_id: "b" }),
    ]);
    expect(byLocation.calls[0].body).toMatchObject({ interval: "P1D", group_by: ["interval", "location"] });
    expect(byLocation.data.performanceRows.map((r: any) => r.groupKey)).toEqual([
      { locationId: "a", intervalStart: day(0) },
      { locationId: "b", intervalStart: day(0) },
    ]);
    const project = await call("api_performance_overview", { ...THREE_DAYS, interval: "P1D", group_by: ["interval"] });
    expect(project.calls[0].body).toMatchObject({ interval: "P1D", group_by: ["interval"] });
    const locations = await call("api_performance_overview", { ...THREE_DAYS, group_by: ["location"] });
    expect(locations.calls[0].body).toMatchObject({ group_by: ["location"] });
  });

  it.each([
    ["monitor_health", { monitorId: "m1", ...THIRTY_DAYS, interval: "PT1H" }, "interval allowed for this window and grouping is PT12H"],
    // Four days of 40 locations: the named locations count toward the limit.
    [
      "api_performance_overview",
      { ...THREE_DAYS, interval: "P1D", locationIds: Array.from({ length: 40 }, (_, n) => `l${n}`) },
      "interval allowed for this window and grouping is P7D",
    ],
    ["monitor_health", { monitorId: "m1", ...THREE_DAYS, group_by: ["interval"] }, 'group_by "interval" needs an interval'],
    ["monitor_health", { monitorId: "m1", ...THREE_DAYS, interval: "1 day" }, "P1D"],
  ])("refuses %s before any request: %j", async (name, args, message) => {
    const { result, text, calls } = await call(name, args);
    expect(result.isError).toBe(true);
    expect(text).toContain(message);
    expect(calls).toHaveLength(0);
  });

  it("says an interval can still be too small only when the groups are not all counted", async () => {
    const unknown = await call("api_performance_overview", { ...THIRTY_DAYS, interval: "PT1H" });
    expect(unknown.text).toContain("is PT12H. Monitors and locations are only known after the query");
    const exact = await health({ ...THIRTY_DAYS, interval: "PT1H" });
    expect(exact.text).toContain("is PT12H.");
    expect(exact.text).not.toContain("only known after the query");
  });

  it("refuses more rows than the limit once the groups are known", async () => {
    const rows = Array.from({ length: 90 }, (_, n) => bucket(n % 30, { monitor_id: `m${Math.floor(n / 30)}` }));
    const { result, text } = await call("api_performance_overview", { ...THIRTY_DAYS, interval: "P1D" }, rows);
    expect(result.isError).toBe(true);
    expect(text).toContain("Too many rows: 90");
    expect(text).toContain("Too many rows: 90 (one per time bucket and group)");
    expect(text).toContain("An interval of P7D or larger fits");
    expect(text).not.toContain(day(0));
  });

  it("says how to get under the limit when no interval can, or the response is too large", async () => {
    const rows = Array.from({ length: 90 }, (_, n) => bucket(0, { monitor_id: `m${n}` }));
    const none = await call("api_performance_overview", { ...THREE_DAYS, interval: "P1D" }, rows);
    expect(none.text).toContain("No interval fits this window and grouping: omit interval");

    const client = await connect("proj", {
      invoke: async () => {
        throw new TransportError("RESPONSE_TOO_LARGE", "response too large");
      },
    });
    const large = await client.callTool({ name: "api_performance_overview", arguments: { ...THREE_DAYS, interval: "P1D" } });
    expect((large.content as { text: string }[])[0].text).toContain('fewer groups (group_by ["interval"] splits by time only) makes the response smaller.');
  });

  it("keeps the location column when the first row has no location", async () => {
    const { text } = await health({ ...THREE_DAYS, interval: "P1D", group_by: ["location"] }, [bucket(0), bucket(0, { location_id: "a" })]);
    expect(text).toContain("Columns: start locationId samples");
    expect(text).toContain(`${day(0)} - 96`);
    expect(text).toContain(`${day(0)} a 96`);
  });

  it("prints a long location split one line per row when the first row has no location", async () => {
    const rows = Array.from({ length: 30 }, (_, n) => ({
      key: n ? { location_id: `${LOCATION_ID}-${String(n).padStart(2, "0")}` } : {},
      sample_count: 96,
      pass_count: 95,
      metrics,
    }));
    const { text } = await health({ ...THREE_DAYS, group_by: ["location"] }, rows);
    expect(text).toContain("Columns: locationId samples availability total");
    expect(text).toContain("\n- 96 0.9896 1100");
    expect(text).toContain(`\n${LOCATION_ID}-29 96 0.9896 1100`);
    expect(text).not.toContain("on every row");
    expect(text).not.toContain("truncated");
  });

  it("gives no timeline advice when the monitor read is what was too large", async () => {
    const client = await connect("proj", {
      invoke: async () => {
        throw new TransportError("RESPONSE_TOO_LARGE", "response too large");
      },
    });
    const result = await client.callTool({ name: "monitor_health", arguments: { monitorId: "m1", ...THREE_DAYS, interval: "P1D" } });
    const text = (result.content as { text: string }[])[0].text;
    expect(text).toContain("RESPONSE_TOO_LARGE at step getMonitor");
    expect(text).not.toContain("omit interval");
  });

  it.each([
    ["api_performance_overview", {}, "Monitors and locations are"],
    ["api_performance_overview", { locationIds: ["a"] }, "Monitors are"],
    ["monitor_health", { monitorId: "m1", group_by: ["location"] }, "Locations are"],
  ])("names only what %s cannot count before the query: %j", async (name, args, unknown) => {
    const { text } = await call(name, { ...THIRTY_DAYS, interval: "PT1H", ...args });
    expect(text).toContain("Too many rows: 720 time buckets, and one call returns at most 80 rows");
    expect(text).toContain(`is PT12H. ${unknown} only known after the query`);
  });

  it("says what was multiplied when named locations put a call over the limit", async () => {
    const { text } = await call("api_performance_overview", { ...THREE_DAYS, interval: "P1D", locationIds: Array.from({ length: 40 }, (_, n) => `l${n}`) });
    expect(text).toContain("Too many rows: 3 time buckets times 40 locationIds");
  });

  it("returns no rows for an empty window", async () => {
    const { result, data } = await health({ ...THREE_DAYS, interval: "P1D" });
    expect(result.isError).toBeFalsy();
    expect(data.performanceRows).toEqual([]);
  });
});
