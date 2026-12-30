import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerWorkflowTools, type SessionContext } from "../src/mcp/workflowTools";
import type { OperationInvoker } from "../src/arazzo/types";

const WEB = "https://app.example";
// Long and mixed, as path redaction would take for a credential, with characters a URL has to encode.
const ID = "abcd-0123456789abcdefABCDEF/?#=";
const LINK = `${WEB}/tests/result/${encodeURIComponent(ID)}/`;
const selected: SessionContext = { getProjectId: () => "p1", getProjectName: () => "Demo project", webAppUrl: WEB };

/** One result, as `id` in `project`, however it is read. */
const api = (id: string | null, project: string | undefined): OperationInvoker => ({
  invoke: async (req) => {
    const meta = { project_id: project, call_id: "m1", result: "HTTP 503", result_category: "FAIL", url: "https://ex.com/api" };
    if (req.operationId === "run-monitor") return { status: 200, body: { result_id: id, location_id: "l1" } };
    if (req.operationId === "get-result") return { status: 200, body: { id, meta } };
    const results = req.query.result_category === "FAIL" ? [{ ...(id === null ? {} : { id }), meta }] : [];
    return { status: 200, body: { results, meta: { next_cursor: null, more: false, project_id: project } } };
  },
});

async function call(session: SessionContext, invoker: OperationInvoker, name: string, args: Record<string, unknown>) {
  const server = new McpServer({ name: "test", version: "0.0.0" });
  registerWorkflowTools(server, session, invoker);
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await server.connect(serverT);
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await client.connect(clientT);
  const res = await client.callTool({ name, arguments: args });
  return { data: (res.structuredContent as any).data, text: (res.content as any)[0].text as string };
}

/** The part of each tool's data that names the Result, its Project, and its link. */
const TOOLS = [
  { name: "run_and_collect", args: { monitorId: "m1" }, pick: (d: any) => ({ project: d.outcome, result: d.outcome }) },
  { name: "result_detail", args: { resultId: "r1" }, pick: (d: any) => ({ project: d.detail, result: d.detail }) },
  { name: "recent_failures", args: {}, pick: (d: any) => ({ project: d.failures.monitors[0], result: d.failures.monitors[0].sampleResults[0] }) },
];

describe.each(TOOLS)("$name: the Result's link and Project", ({ name, args, pick }) => {
  it("links the Result and names the selected project", async () => {
    const res = await call(selected, api(ID, "p1"), name, args);
    const { project, result } = pick(res.data);
    expect(result).toMatchObject({ resultId: ID, resultUrl: LINK });
    expect(project).toMatchObject({ projectId: "p1", projectName: "Demo project" });
    expect(res.text).toContain(LINK);
  });

  it("does not name a Result's project after the selected one when it is another", async () => {
    const { project, result } = pick((await call(selected, api(ID, "p2"), name, args)).data);
    expect(result.resultUrl).toBe(LINK);
    expect(project.projectId).toBe("p2");
    expect(project).not.toHaveProperty("projectName");
  });

  it("says nothing about the project when the Result does not", async () => {
    const { project, result } = pick((await call(selected, api(ID, undefined), name, args)).data);
    expect(result.resultUrl).toBe(LINK);
    expect(project).not.toHaveProperty("projectId");
    expect(project).not.toHaveProperty("projectName");
  });

  it("gives no link without a web app to link to", async () => {
    const res = await call({ ...selected, webAppUrl: undefined }, api(ID, "p1"), name, args);
    expect(pick(res.data).result.resultUrl).toBeNull();
    expect(res.text).not.toContain("/tests/result/");
  });
});

describe("no Result ID, no link", () => {
  it("result_detail", async () => {
    const res = await call(selected, api(null, "p1"), "result_detail", { resultId: "r1" });
    expect(res.data.detail).toMatchObject({ resultId: null, resultUrl: null });
  });

  it("recent_failures has no sample to link", async () => {
    const res = await call(selected, api(null, "p1"), "recent_failures", {});
    expect(res.data.failures.monitors[0]).toMatchObject({ sampleResultIds: [], sampleResults: [] });
    expect(res.text).not.toContain("/tests/result/");
  });

  it("an ID that would resolve to another page", async () => {
    const res = await call(selected, api("..", "p1"), "result_detail", { resultId: "r1" });
    expect(res.data.detail.resultUrl).toBeNull();
  });
});
