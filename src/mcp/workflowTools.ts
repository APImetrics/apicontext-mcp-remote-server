import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { executeWorkflow } from "../arazzo/executor";
import { API_METRICS, type PerformanceRow } from "../arazzo/transforms/performance";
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
        const envelope = await executeWorkflow(wf, manifest.specVersion, args, invoker, {
          executionId: crypto.randomUUID(),
          projectId: session.getProjectId(),
          now: () => new Date(),
          logger: { log: (event) => console.log(JSON.stringify(event)) },
        });
        // The size cap stops a response before its rows can be counted, so say what makes a timeline smaller.
        if (envelope.error?.code === "RESPONSE_TOO_LARGE" && args.interval !== undefined && envelope.error.stepId !== "getMonitor") {
          envelope.error.message += ' A shorter window, a larger interval, or fewer groups (group_by ["interval"] splits by time only) makes the response smaller.';
        }
        return present(envelope);
      },
    );
  }
}

/** Envelope → MCP result: structured content plus a readable text rendering. */
export function present(env: WorkflowEnvelope) {
  const lines = [env.summary];
  if (env.error) {
    lines.push(`Error ${env.error.code}${env.error.stepId ? ` at step ${env.error.stepId}` : ""}: ${env.error.message}`);
  }
  for (const w of env.warnings) lines.push(`Warning ${w.code}: ${w.message}`);
  if (env.status !== "error") {
    const data = renderData(env.data as Record<string, unknown>);
    lines.push(data.length > MAX_TEXT_CHARS ? `${data.slice(0, MAX_TEXT_CHARS)}\n… (truncated; full data in structured content)` : data);
  }
  lines.push(`executionId ${env.lineage.executionId} · project ${env.lineage.projectId ?? "none"}`);
  return {
    content: [{ type: "text" as const, text: lines.join("\n\n") }],
    structuredContent: env as unknown as Record<string, unknown>,
    ...(env.status === "error" ? { isError: true } : {}),
  };
}

/**
 * A timeline as pretty JSON is far longer than the text limit, so time-bucketed performance rows are printed one per
 * line, ahead of the rest of the data. Rows split by location alone are printed the same way when their JSON is over
 * the limit. The raw API results repeat them and are left out of the text only.
 */
function renderData(data: Record<string, unknown>): string {
  const pretty = JSON.stringify(data, null, 2);
  const key = ["performanceRows", "rows"].find((k) => {
    const all = (data[k] as PerformanceRow[] | undefined) ?? [];
    if (all[0]?.groupKey.intervalStart) return true;
    // A row without a location id can sort first, so every row is checked.
    return pretty.length > MAX_TEXT_CHARS && all.some((r) => r.groupKey.locationId) && !all.some((r) => r.groupKey.monitorId);
  });
  if (!key) return pretty;
  const rows = data[key] as PerformanceRow[];
  const { [key]: _rows, performance: _raw, ...rest } = data;

  // An id that is the same on every row is printed once.
  const ids = (["monitorId", "locationId"] as const).filter((id) => rows.some((r) => r.groupKey[id]));
  const shared = ids.filter((id) => rows.every((r) => r.groupKey[id] === rows[0].groupKey[id]));
  const ms = (v: number | null) => (v === null ? "-" : Math.round(v));
  const varying = ids.filter((id) => !shared.includes(id));
  const names = API_METRICS.filter((m) => rows.some((r) => r.metrics[m]));
  const timeline = Boolean(rows[0].groupKey.intervalStart);
  const lines = rows.map((r) =>
    [
      ...(timeline ? [r.groupKey.intervalStart] : []),
      ...varying.map((id) => r.groupKey[id] ?? "-"),
      r.sampleCount,
      r.availability ?? "-",
      ...names.map((m) => ms(r.metrics[m]?.p50 ?? null)),
    ].join(" "),
  );
  const header = [
    `${timeline ? "Timeline, one line per row (start of bucket, UTC)" : "One line per row"}. Full ${key} in structured content.`,
    `Columns: ${[...(timeline ? ["start"] : []), ...varying, "samples", "availability", ...names].join(" ")} (metric columns are p50 in ms).`,
  ];
  header.push(...shared.map((id) => `${id}=${rows[0].groupKey[id]} on every row.`));
  return [...header, ...lines, JSON.stringify(rest, null, 2)].join("\n");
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
