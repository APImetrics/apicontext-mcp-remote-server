import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { executeWorkflow } from "../arazzo/executor";
import type { Manifest, ManifestWorkflow, OperationInvoker, WorkflowEnvelope } from "../arazzo/types";
import { toZod } from "./schema";
import manifestJson from "../generated/manifest.json";

/** What workflow tools need from the session — nothing else. */
export interface SessionContext {
  getProjectId(): string | undefined;
}

const manifest = manifestJson as unknown as Manifest;
const MAX_TEXT_CHARS = 20_000;

/**
 * Register one MCP tool per compiled workflow. Nothing here is workflow
 * specific: names, descriptions, schemas and annotations all come from the
 * manifest, and every tool returns the standard result envelope.
 */
export function registerWorkflowTools(server: McpServer, session: SessionContext, invoker: OperationInvoker): void {
  for (const wf of manifest.workflows) {
    server.registerTool(
      wf.workflowId,
      {
        title: wf.title,
        description: wf.description,
        inputSchema: toZod(wf.inputs) as z.ZodObject,
        outputSchema: envelopeShape(wf),
        annotations: { title: wf.title, ...wf.annotations },
      },
      async (args: Record<string, unknown>) => {
        const projectId = session.getProjectId();
        const envelope = await executeWorkflow(wf, manifest.specVersion, args, invoker, {
          executionId: crypto.randomUUID(),
          projectId,
          now: () => new Date(),
          logger: { log: (event) => console.log(JSON.stringify(event)) },
        });
        if (session.getProjectId() !== projectId) {
          envelope.warnings.unshift({
            code: "PROJECT_CHANGED",
            message: "The selected project changed during this request. Check the original project before acting on this response.",
          });
        }
        return present(envelope);
      },
    );
  }
}

/** Envelope → MCP result: structured content plus a readable text rendering. */
export function present(env: WorkflowEnvelope) {
  const header = `Status ${env.status} · project ${env.lineage.projectId ?? "none"}`;
  const lines = [env.error ? `${header} · ${env.error.code}` : header, env.summary];
  if (env.error) {
    lines.push(`Error ${env.error.code}${env.error.stepId ? ` at step ${env.error.stepId}` : ""}: ${env.error.message}`);
  }
  for (const w of env.warnings) lines.push(`Warning ${w.code}: ${w.message}`);
  if (env.status !== "error") {
    const data = JSON.stringify(env.data, null, 2);
    lines.push(data.length > MAX_TEXT_CHARS ? `${data.slice(0, MAX_TEXT_CHARS)}\n… (truncated; full data in structured content)` : data);
  }
  lines.push(`executionId ${env.lineage.executionId} · project ${env.lineage.projectId ?? "none"}`);
  return {
    content: [{ type: "text" as const, text: lines.join("\n\n") }],
    structuredContent: env as unknown as Record<string, unknown>,
    ...(env.status === "error" ? { isError: true } : {}),
  };
}

/** Output schema = the standard envelope, with `data` keys from the workflow. */
function envelopeShape(wf: ManifestWorkflow): Record<string, z.ZodType> {
  const dataKeys = [...Object.keys(wf.outputs), ...Object.keys(wf.transforms)];
  return {
    status: z.enum(["ok", "partial", "error"]),
    data: z.object(Object.fromEntries(dataKeys.map((k) => [k, z.unknown()]))).loose(),
    summary: z.string(),
    warnings: z.array(z.object({ code: z.string(), message: z.string(), stepId: z.string().optional() })),
    quality: z.object({
      completeness: z.number(),
      stepsSucceeded: z.number(),
      stepsAttempted: z.number(),
      retries: z.number(),
    }),
    lineage: z.object({
      projectId: z.string().nullable(),
      workflowId: z.string(),
      workflowVersion: z.string(),
      specVersion: z.string(),
      executedAt: z.string(),
      executionId: z.string(),
      // Mirrors OperationLineage: paginated steps add `page`, the apply tool adds `mutation` and `actionId`.
      // Clients that validate structuredContent against this schema (the APImetrics MCP agent does) reject
      // an envelope carrying a property the schema does not declare.
      operations: z.array(
        z.object({
          stepId: z.string(),
          operationId: z.string(),
          status: z.number(),
          attempt: z.number(),
          page: z.number().int().optional(),
          mutation: z.boolean().optional(),
          actionId: z.string().optional(),
        }),
      ),
      sourceIds: z.record(z.string(), z.unknown()),
    }),
    execution: z.object({ durationMs: z.number(), stepsExecuted: z.number(), timedOut: z.boolean() }),
    artifacts: z.array(z.unknown()),
    error: z
      .object({
        code: z.string(),
        message: z.string(),
        stepId: z.string().optional(),
        operationId: z.string().optional(),
        httpStatus: z.number().optional(),
        detail: z.string().optional(),
      })
      .optional(),
  };
}
