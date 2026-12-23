import { describe, expect, it } from "vitest";
import {
  AGENT_HEADER,
  HTTP_TAGS,
  planMonitoringConfiguration,
} from "../src/arazzo/transforms/planner/planMonitoringConfiguration";
import type { ConfigurationPlan, PlanAction } from "../src/arazzo/transforms/planner/types";

// ── Fixtures ────────────────────────────────────────────────────────────────

const AGENTS = {
  agents: {
    "fr-api-1": { agent: { country: "FR", continent: "EU" }, agent_type: "api" },
    "fr-www-1": { agent: { country: "FR", continent: "EU" }, agent_type: "www" },
    "de-api-1": { agent: { country: "DE", continent: "EU" }, agent_type: "api" },
    "de-www-1": { agent: { country: "DE", continent: "EU" }, agent_type: "www" },
    "us-api-1": { agent: { country: "US", continent: "NA" } },
  },
  regions: [
    { id: "eu", locations: ["fr-api-1", "fr-www-1", "de-api-1", "de-www-1"] },
    { id: "all", locations: ["fr-api-1", "fr-www-1", "de-api-1", "de-www-1", "us-api-1"] },
  ],
};

const DESIRED = {
  brand: "Example",
  markets: [
    {
      key: "fr_fr",
      name: "France",
      region: "Country:FR",
      journeys: [
        { key: "home", label: "Home", url: "https://ex.com/fr" },
        { key: "plp", label: "Product listing", url: "https://ex.com/fr/products" },
      ],
    },
    { key: "de_de", name: "Germany", region: "Country:DE", journeys: [{ key: "home", label: "Home", url: "https://ex.com/de" }] },
  ],
  consistency: { enabled: true, locationIds: ["fr-api-1", "de-api-1"], workflowMarketKeys: ["fr_fr"] },
};

const httpMonitor = (id: string, name: string, over: Record<string, any> = {}) => ({
  id,
  meta: { monitor_type: "api", name, tags: [...HTTP_TAGS], project_id: "p1", last_update: "2026-09-01", ...over.meta },
  request: { method: "GET", url: "https://ex.com/fr", headers: [{ ...AGENT_HEADER }], ...over.request },
});

function plan(over: Record<string, unknown> = {}): Promise<ConfigurationPlan> {
  return planMonitoringConfiguration({
    desired: DESIRED,
    monitors: [],
    workflows: [],
    schedules: [],
    agents: AGENTS,
    projectId: "p1",
    ...over,
  });
}

const byId = (p: ConfigurationPlan, id: string): PlanAction => {
  const a = p.actions.find((x) => x.actionId === id);
  if (!a) throw new Error(`no action ${id}; have ${p.actions.map((x) => x.actionId).join(", ")}`);
  return a;
};
const ref = (actionId: string, pointer = "/id") => ({ $actionRef: actionId, pointer });

// ── Tests ───────────────────────────────────────────────────────────────────

describe("planMonitoringConfiguration", () => {
  it("plans a complete bundle for an empty project", async () => {
    const p = await plan();
    expect(p.status).toBe("ready");
    expect(p.conflicts).toEqual([]);
    const resource = p.actions.filter((a) => a.disposition !== "verify");
    expect(resource.every((a) => a.disposition === "create")).toBe(true);
    // 3 journeys × (HTTP + browser) + 2 workflows + 2 markets × 3 schedules + 1 consistency
    expect(resource).toHaveLength(6 + 2 + 6 + 1);
    expect(p.actions.filter((a) => a.disposition === "verify")).toHaveLength(15);
    expect(p.actions.map((a) => a.phase)).toEqual([...p.actions.map((a) => a.phase)].sort((a, b) => a - b));

    const http = byId(p, "create_http_fr_fr_home");
    expect(http).toMatchObject({
      phase: 1,
      operationId: "create-call",
      resourceType: "http_monitor",
      requestBody: {
        meta: { name: "[fr_fr] Example — Home (HTTP)", tags: ["standard_headers", "timeout:60", "full_dns"] },
        request: { method: "GET", url: "https://ex.com/fr", headers: [{ key: "X-APIContext-Agent", value: "true" }] },
      },
      rollback: { kind: "delete", operationId: "delete-call", pathParameters: { call_id: ref("create_http_fr_fr_home") } },
      verification: { operationId: "get-call", pathParameters: { call_id: ref("create_http_fr_fr_home") } },
    });
    expect(byId(p, "create_browser_fr_fr_home").requestBody).toEqual({
      name: "[fr_fr] Example — Home (browser)",
      url: "https://ex.com/fr",
      tags: ["standard_headers", "timeout:60", "browser_agent", "noredirect"],
    });
    expect(p.summary).toMatch(/nothing has been configured/);
  });

  it("builds HTTP-only workflows in journey order with no browser ids", async () => {
    const p = await plan();
    const wf = byId(p, "create_workflow_fr_fr");
    expect(wf.requestBody).toEqual({
      meta: { name: "[fr_fr] Example — Journey workflow" },
      workflow: { call_ids: [ref("create_http_fr_fr_home"), ref("create_http_fr_fr_plp")], stop_on_failure: true },
    });
    expect(wf.dependsOn).toEqual(["create_http_fr_fr_home", "create_http_fr_fr_plp"]);
    expect(JSON.stringify(wf.requestBody)).not.toContain("browser");
  });

  it("gives every schedule complete target membership", async () => {
    const p = await plan();
    expect(byId(p, "create_schedule_http_fr_fr_http").requestBody).toEqual({
      name: "[fr_fr] Example — HTTP schedule",
      frequency: 300,
      targets: [ref("create_http_fr_fr_home"), ref("create_http_fr_fr_plp")],
      regions: ["Country:FR"],
      locations: [],
    });
    expect((byId(p, "create_schedule_browser_fr_fr_browser").requestBody as any).targets).toEqual([
      ref("create_browser_fr_fr_home"),
      ref("create_browser_fr_fr_plp"),
    ]);
    expect(byId(p, "create_schedule_workflow_fr_fr_workflow").requestBody).toMatchObject({
      frequency: 1800,
      targets: [ref("create_workflow_fr_fr")],
    });
    const consistency = byId(p, "create_schedule_consistency_consistency");
    expect(consistency).toMatchObject({
      phase: 4,
      requestBody: { frequency: 3600, targets: [ref("create_workflow_fr_fr")], regions: [], locations: ["fr-api-1", "de-api-1"] },
    });
    // Schedule ids come back at /meta/id.
    expect(byId(p, "verify_schedule_consistency_consistency").pathParameters).toEqual({
      schedule_id: ref("create_schedule_consistency_consistency", "/meta/id"),
    });
    // 86400/300 × 2 targets × 1 FR API agent
    expect(byId(p, "create_schedule_http_fr_fr_http").estimatedExecutionsPerDay).toBe(576);
  });

  it("is deterministic and hashes desired state + project + inventory, not time", async () => {
    const a = await plan();
    const b = await plan();
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    expect(a.planHash).toMatch(/^[0-9a-f]{64}$/);

    const monitors = [httpMonitor("x1", "unrelated A"), httpMonitor("x2", "unrelated B", { request: { url: "https://other.example/" } })];
    const withInv = await plan({ monitors });
    const reordered = await plan({ monitors: [...monitors].reverse() });
    expect(withInv.inventoryFingerprint).not.toBe(a.inventoryFingerprint);
    expect(withInv.planHash).not.toBe(a.planHash);
    expect(reordered.inventoryFingerprint).toBe(withInv.inventoryFingerprint);
    expect((await plan({ projectId: "p2" })).planHash).not.toBe(a.planHash);
  });

  it("reuses an exactly matching resource and references it by id", async () => {
    const existing = httpMonitor("m1", "[fr_fr] Example — Home (HTTP)", {
      meta: { tags: [...HTTP_TAGS, "team:web"] },
      request: { url: "https://EX.com/fr/", headers: [{ key: "x-apicontext-agent", value: "true" }] },
    });
    const p = await plan({ monitors: [existing] });
    const reuse = byId(p, "reuse_http_fr_fr_home");
    expect(reuse).toMatchObject({ operationId: null, requestBody: null, rollback: null });
    expect(reuse.verification?.pathParameters).toEqual({ call_id: "m1" });
    expect((byId(p, "create_workflow_fr_fr").requestBody as any).workflow.call_ids[0]).toBe("m1");
    expect(p.rollbackInventory.some((r) => r.actionId === "reuse_http_fr_fr_home")).toBe(false);
    expect(p.status).toBe("ready");
  });

  it("proposes an update for a unique same-name resource with drift", async () => {
    const existing = httpMonitor("m1", "[fr_fr] Example — Home (HTTP)", {
      meta: { tags: ["standard_headers", "team:web"] },
      request: { headers: [{ key: "Accept", value: "text/html" }] },
    });
    const p = await plan({ monitors: [existing] });
    const upd = byId(p, "update_http_fr_fr_home");
    expect(upd).toMatchObject({
      operationId: "update-call",
      pathParameters: { call_id: "m1" },
      before: { id: "m1", tags: ["standard_headers", "team:web"] },
      rollback: { kind: "restore", operationId: "update-call", pathParameters: { call_id: "m1" } },
    });
    expect((upd.requestBody as any).meta.tags).toEqual(["standard_headers", "team:web", "timeout:60", "full_dns"]);
    expect((upd.requestBody as any).request.headers).toEqual([
      { key: "Accept", value: "text/html" },
      { key: "X-APIContext-Agent", value: "true" },
    ]);
    expect(upd.reason).toMatch(/tags \(missing timeout:60, full_dns\)/);
    expect(p.status).toBe("needs_review");
  });

  it("reports ambiguous same-name candidates as conflicts and blocks dependants", async () => {
    const name = "[fr_fr] Example — Home (HTTP)";
    const p = await plan({ monitors: [httpMonitor("m1", name), httpMonitor("m2", name)] });
    const c = byId(p, "conflict_http_fr_fr_home");
    expect(c).toMatchObject({ operationId: null, before: { candidates: ["m1", "m2"] } });
    expect(byId(p, "blocked_workflow_fr_fr").operationId).toBeNull();
    expect(byId(p, "blocked_schedule_http_fr_fr_http").operationId).toBeNull();
    expect(byId(p, "blocked_schedule_consistency_consistency").operationId).toBeNull();
    expect(p.status).toBe("blocked");
  });

  it("treats multiple same-URL monitors as a conflict", async () => {
    const p = await plan({
      monitors: [httpMonitor("m1", "someone else's A"), httpMonitor("m2", "someone else's B", { request: { url: "https://ex.com/fr/" } })],
    });
    expect(byId(p, "conflict_http_fr_fr_home").before).toEqual({ candidates: ["m1", "m2"] });
    expect(p.status).toBe("blocked");
  });

  it("warns (but creates) when one unrelated monitor already targets the URL", async () => {
    const p = await plan({ monitors: [httpMonitor("m9", "legacy check")] });
    expect(byId(p, "create_http_fr_fr_home").disposition).toBe("create");
    expect(p.warnings).toContainEqual(expect.objectContaining({ code: "SAME_URL_EXISTS", candidates: ["m9"] }));
    expect(p.status).toBe("needs_review");
  });

  // Inventory and find return URLs without user info, query and fragment. Sending one back must not overwrite the stored URL.
  const HOME = "[fr_fr] Example — Home (HTTP)";

  it.each([
    ["a query", "https://ex.com/fr?api_key=k"],
    ["user info", "https://u:pw@ex.com/fr"],
    ["a fragment", "https://ex.com/fr#/checkout"],
  ])("does not update a monitor whose stored URL has %s the requested URL leaves out", async (_, stored) => {
    const monitors = [httpMonitor("m1", HOME, { meta: { tags: [] }, request: { url: stored } })];
    const p = await plan({ monitors });
    const c = byId(p, "conflict_http_fr_fr_home");
    expect(c).toMatchObject({ operationId: null, requestBody: null, rollback: null, before: { candidates: ["m1"] } });
    expect(c.reason).toMatch(/full URL/);
    expect(c.reason).not.toContain(stored);
    expect(p.status).toBe("blocked");
  });

  it.each([
    ["user info while keeping the query", "https://u:pw@ex.com/fr?x=1", "https://ex.com/fr?x=1"],
    ["a fragment while keeping the query", "https://ex.com/fr?x=1#/a", "https://ex.com/fr?x=1"],
    ["a query while keeping the user info", "https://u:pw@ex.com/fr?x=1", "https://u:pw@ex.com/fr"],
  ])("does not update a monitor whose stored URL keeps %s the sent URL leaves out", async (_, stored, sent) => {
    const desired = { ...DESIRED, markets: [{ ...DESIRED.markets[0], journeys: [{ key: "home", label: "Home", url: sent }] }] };
    const monitors = [httpMonitor("m1", HOME, { meta: { tags: [] }, request: { url: stored } })];
    const p = await plan({ desired: { ...desired, consistency: { enabled: false } }, monitors });
    const c = byId(p, "conflict_http_fr_fr_home");
    expect(c).toMatchObject({ operationId: null });
    expect(c.reason).toMatch(/full URL/);
  });

  it("still plans an update when the full stored URL is sent", async () => {
    const url = "https://ex.com/fr?api_key=k";
    const desired = { ...DESIRED, markets: [{ ...DESIRED.markets[0], journeys: [{ key: "home", label: "Home", url }] }] };
    const monitors = [httpMonitor("m1", HOME, { meta: { tags: [] }, request: { url } })];
    const p = await plan({ desired: { ...desired, consistency: { enabled: false } }, monitors });
    expect((byId(p, "update_http_fr_fr_home").requestBody as any).request.url).toBe(url);
  });

  it("does not take a redaction placeholder as a URL", async () => {
    for (const url of ["https://ex.com/fr?[redacted]", "https://[redacted]@ex.com/fr"]) {
      const desired = { ...DESIRED, consistency: { enabled: false }, markets: [{ ...DESIRED.markets[0], journeys: [{ key: "home", label: "Home", url }] }] };
      const p = await plan({ desired });
      expect(byId(p, "conflict_http_fr_fr_home").reason).toMatch(/full URL/);
    }
  });

  it("warns when a monitor under another name holds more of the requested URL", async () => {
    const p = await plan({ monitors: [httpMonitor("m9", "legacy check", { request: { url: "https://ex.com/fr?api_key=k" } })] });
    expect(byId(p, "create_http_fr_fr_home").disposition).toBe("create");
    expect(p.warnings).toContainEqual(expect.objectContaining({ code: "FULLER_URL_EXISTS", logicalKey: "fr_fr_home", candidates: ["m9"] }));
    expect(p.status).toBe("needs_review");
  });

  it("does not warn about a fuller URL when the sent URL has a differing query", async () => {
    // The stored URL holds more detail (user info), but the sent URL's query differs, so it is a different target, not a less-detailed form.
    const desired = { ...DESIRED, consistency: { enabled: false }, markets: [{ ...DESIRED.markets[0], journeys: [{ key: "home", label: "Home", url: "https://ex.com/fr?y=2" }] }] };
    const p = await plan({ desired, monitors: [httpMonitor("m9", "legacy check", { request: { url: "https://u:pw@ex.com/fr?x=1" } })] });
    expect(byId(p, "create_http_fr_fr_home").disposition).toBe("create");
    expect(p.warnings.map((w) => w.code)).not.toContain("FULLER_URL_EXISTS");
  });

  it("still warns about a fuller URL when the sent URL has no query", async () => {
    const p = await plan({ monitors: [httpMonitor("m9", "legacy check", { request: { url: "https://u:pw@ex.com/fr?x=1" } })] });
    expect(p.warnings).toContainEqual(expect.objectContaining({ code: "FULLER_URL_EXISTS", candidates: ["m9"] }));
  });

  it("blocks when a region is not served by the project's agents", async () => {
    const desired = {
      ...DESIRED,
      consistency: { enabled: false },
      markets: [
        ...DESIRED.markets,
        { key: "jp_jp", name: "Japan", region: "Country:JP", journeys: [{ key: "home", label: "Home", url: "https://ex.com/jp" }] },
        { key: "us_us", name: "USA", region: "Country:US", journeys: [{ key: "home", label: "Home", url: "https://ex.com/us" }] },
      ],
    };
    const p = await plan({ desired });
    expect(p.conflicts.map((c) => [c.code, c.logicalKey])).toEqual([
      ["REGION_UNSUPPORTED", "jp_jp"],
      ["REGION_UNSUPPORTED_BROWSER", "jp_jp"],
      ["REGION_UNSUPPORTED_BROWSER", "us_us"],
    ]);
    expect(byId(p, "blocked_schedule_http_jp_jp_http").reason).toMatch(/no API agents serve region Country:JP/);
    expect(byId(p, "create_schedule_http_us_us_http").disposition).toBe("create");
    expect(byId(p, "blocked_schedule_browser_us_us_browser").disposition).toBe("blocked");
    expect(p.status).toBe("blocked");
  });

  it("blocks a consistency schedule with unknown or incompatible locations", async () => {
    const desired = { ...DESIRED, consistency: { enabled: true, locationIds: ["fr-api-1", "nope", "fr-www-1"], workflowMarketKeys: ["fr_fr"] } };
    const p = await plan({ desired });
    const codes = p.conflicts.map((c) => c.code);
    expect(codes).toContain("LOCATION_UNKNOWN");
    expect(codes).toContain("LOCATION_INCOMPATIBLE");
    expect(byId(p, "blocked_schedule_consistency_consistency").disposition).toBe("blocked");
  });

  it("rejects structurally invalid desired states without planning actions", async () => {
    const desired = {
      brand: "Example",
      markets: [
        { key: "fr_fr", name: "France", region: "Country:FR", journeys: [{ key: "home", label: "Home", url: "http://ex.com/fr" }] },
        { key: "fr_fr", name: "Dup", region: "Country:FR", journeys: [{ key: "home", label: "Home", url: "https://ex.com" }] },
      ],
    };
    const p = await plan({ desired });
    expect(p.status).toBe("blocked");
    expect(p.actions).toEqual([]);
    expect(p.conflicts.map((c) => c.code).sort()).toEqual(["DUPLICATE_MARKET_KEY", "INVALID_URL"]);
  });

  it("never proposes deletion or runs anything, and only uses known operations", async () => {
    const drifted = httpMonitor("m1", "[fr_fr] Example — Home (HTTP)", { meta: { tags: [] } });
    const p = await plan({ monitors: [drifted] });
    const ops = new Set(p.actions.map((a) => a.operationId).filter(Boolean));
    for (const op of ops) expect(op).toMatch(/^(create|update)-(call|browser-monitor|workflow|schedule)$|^(get-call|read-browser-monitor|get-workflow|get-schedule)$/);
    expect([...ops].some((op) => op!.startsWith("delete"))).toBe(false);
    expect(p.rollbackInventory.map((r) => r.kind)).toContain("restore");
  });
});
