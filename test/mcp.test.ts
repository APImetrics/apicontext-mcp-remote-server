import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerWorkflowTools } from "../src/mcp/workflowTools";
import { registerDiscoveryTools } from "../src/mcp/discoveryTools";
import type { OperationInvoker, OperationRequest } from "../src/arazzo/types";

/**
 * Drives the real MCP SDK over an in-memory transport so tool descriptions,
 * schemas, annotations, and output-schema validation are exercised exactly as
 * a client would see them. The API is faked at the OperationInvoker boundary.
 */
async function connect(projectId: string | undefined, invoker: OperationInvoker) {
  const server = new McpServer({ name: "test", version: "0.0.0" });
  registerWorkflowTools(server, { getProjectId: () => projectId }, invoker);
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

/** A fake APIcontext: two pages of monitors, and fixed responses for everything else. */
const fakeApi = (calls: OperationRequest[] = []): OperationInvoker => ({
  invoke: async (req) => {
    calls.push(req);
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
      default:
        return { status: 404, body: { message: `unexpected ${req.operationId}` } };
    }
  },
});

const WINDOW = { from: "2026-09-23T00:00:00Z", to: "2026-09-24T00:00:00Z" };
const CALLS: Record<string, Record<string, unknown>> = {
  monitor_health: { monitorId: "m1", ...WINDOW },
  project_inventory: {},
  api_performance_overview: { ...WINDOW },
  browser_performance_overview: { ...WINDOW, locationIds: ["fr-www-1"] },
  regional_performance_evidence: { ...WINDOW, locationIds: ["fr-api-1", "de-api-1"], baselineLocationId: "fr-api-1" },
  plan_demo_monitoring_setup: {
    brand: "Example",
    markets: [{ key: "fr_fr", name: "France", region: "Country:FR", journeys: [{ key: "home", label: "Home", url: "https://ex.com/fr" }] }],
  },
};

describe("MCP surface", () => {
  it("lists every workflow plus discovery tools, all read-only", async () => {
    const client = await connect("p1", fakeApi());
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...Object.keys(CALLS), "describe_operation", "search_operations"].sort());
    expect(tools.map((t) => t.name)).not.toContain("call_operation");
    for (const t of tools) {
      expect(t.annotations?.readOnlyHint, t.name).toBe(true);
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
    const planner = tools.find((t) => t.name === "plan_demo_monitoring_setup")!;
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
  });

  it("plans from inventory calls only, merging paginated monitors", async () => {
    const calls: OperationRequest[] = [];
    const client = await connect("p1", fakeApi(calls));
    const res = await client.callTool({ name: "plan_demo_monitoring_setup", arguments: CALLS.plan_demo_monitoring_setup });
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
      name: "plan_demo_monitoring_setup",
      arguments: { ...CALLS.plan_demo_monitoring_setup, apiKey: "secret" },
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
      ...WINDOW,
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
});
