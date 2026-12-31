import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Manifest } from "../arazzo/types";
import manifestJson from "../generated/manifest.json";
import operationsJson from "../generated/operations.json";

interface OperationSummary {
  operationId: string;
  method: string;
  path: string;
  summary?: string;
  description?: string;
  tags: string[];
  readOnly: boolean;
  parameters: { name: string; in: string; required: boolean; type?: string; description?: string }[];
  requestBody?: { required: boolean; properties: Record<string, string>; requiredProperties: string[] };
}

const operations = operationsJson as unknown as OperationSummary[];
const byId = new Map(operations.map((o) => [o.operationId, o]));
const allTags = [...new Set(operations.flatMap((o) => o.tags))].sort();
const manifest = manifestJson as unknown as Manifest;

/** operationId → workflows that already use it. */
const usedBy = new Map<string, string[]>();
for (const wf of manifest.workflows) {
  for (const s of wf.steps) usedBy.set(s.operationId, [...(usedBy.get(s.operationId) ?? []), wf.workflowId]);
}

const NOTE =
  "Discovery only: operations are not directly callable. Use the workflow tools; if none covers this, the operation is a candidate for a new Arazzo workflow.";

/**
 * Read-only discovery over the pinned OpenAPI index. These tools help find
 * gaps in the curated workflow set; they are not an execution path.
 * (A generic call_operation tool is intentionally not registered.)
 */
export function registerDiscoveryTools(server: McpServer): void {
  server.registerTool(
    "search_operations",
    {
      title: "Search API operations",
      description: `Search the APIContext API's operations by keyword and optional tag. ${NOTE}`,
      inputSchema: {
        query: z.string().min(2).describe("Keywords, e.g. 'monitor performance' or 'results'."),
        tag: z.string().optional().describe("Restrict to an OpenAPI tag."),
        limit: z.number().int().min(1).max(50).optional().describe("Max results (default 15)."),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ query, tag, limit }) => {
      if (tag && !allTags.some((t) => t.toLowerCase() === tag.toLowerCase())) {
        const note = `Unknown tag "${tag}". Available tags: ${allTags.join(", ")}.`;
        return { content: [{ type: "text", text: JSON.stringify({ note, total: 0, returned: 0, results: [] }, null, 2) }] };
      }
      const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
      const matches = operations
        .filter((o) => !tag || o.tags.some((t) => t.toLowerCase() === tag.toLowerCase()))
        .map((o) => {
          const hay = `${o.operationId} ${o.path} ${o.summary ?? ""} ${o.tags.join(" ")} ${o.description ?? ""}`.toLowerCase();
          return { o, score: terms.reduce((n, t) => n + (hay.includes(t) ? 1 : 0), 0) };
        })
        .filter((h) => h.score > 0)
        .sort((a, b) => b.score - a.score || a.o.operationId.localeCompare(b.o.operationId));
      const results = matches.slice(0, limit ?? 15).map(({ o }) => ({
        operationId: o.operationId,
        method: o.method,
        path: o.path,
        summary: o.summary,
        readOnly: o.readOnly,
        usedByWorkflows: usedBy.get(o.operationId) ?? [],
      }));
      return {
        content: [{ type: "text", text: JSON.stringify({ note: NOTE, total: matches.length, returned: results.length, results }, null, 2) }],
      };
    },
  );

  server.registerTool(
    "describe_operation",
    {
      title: "Describe an API operation",
      description: `Show one operation's parameters and request-body shape. ${NOTE}`,
      inputSchema: { operationId: z.string().describe("An operationId from search_operations.") },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ operationId }) => {
      const op = byId.get(operationId);
      if (!op) {
        return {
          content: [{ type: "text", text: `Unknown operationId "${operationId}". Use search_operations.` }],
          isError: true,
        };
      }
      return {
        content: [
          { type: "text", text: JSON.stringify({ ...op, usedByWorkflows: usedBy.get(op.operationId) ?? [], note: NOTE }, null, 2) },
        ],
      };
    },
  );
}
