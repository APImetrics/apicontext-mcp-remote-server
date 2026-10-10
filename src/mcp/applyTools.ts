import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { applyPlan } from "../apply/executor";
import type { Manifest, OperationInvoker } from "../arazzo/types";
import manifestJson from "../generated/manifest.json";
import { toZod } from "./schema";
import { present, type SessionContext } from "./workflowTools";

const manifest = manifestJson as unknown as Manifest;
const PLAN_WORKFLOW_ID = "brand_market_monitoring_setup";

/**
 * apply_monitoring_plan — the only tool that changes configuration. Its input
 * is the same desired state as the planning tool plus the reviewed planHash;
 * the server re-plans and applies only if the hash still matches.
 */
export function registerApplyTools(server: McpServer, session: SessionContext, invoker: OperationInvoker): void {
  const planWorkflow = manifest.workflows.find((w) => w.workflowId === PLAN_WORKFLOW_ID);
  if (!planWorkflow) return; // planner not compiled in; nothing to apply

  const desiredShape = toZod(planWorkflow.inputs) as z.ZodObject;
  const inputSchema = desiredShape.extend({
    planHash: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .describe("The planHash from brand_market_monitoring_setup that a human reviewed. Applying is refused if the live plan differs."),
    mode: z
      .enum(["apply", "dry_run"])
      .default("apply")
      .describe("dry_run lists the actions in execution order without making any requests."),
    applyUpdates: z
      .boolean()
      .default(false)
      .describe("Allow `update` actions that change existing resources. Off by default; creates and reuse only."),
    rollbackOnFailure: z
      .boolean()
      .default(true)
      .describe("If the run fails part-way, delete what this run created and restore what it updated."),
  });

  server.registerTool(
    "apply_monitoring_plan",
    {
      title: "Apply a reviewed monitoring plan",
      description:
        "Execute the plan produced by brand_market_monitoring_setup for the same desired state. " +
        "Creates the planned HTTP/browser monitors, workflows and schedules in the selected project, in dependency order, " +
        "then verifies each by reading it back. Pass the planHash a human reviewed: the server recomputes the plan against " +
        "live inventory and refuses if it differs (inventory changed) or is blocked. Existing matching resources are reused; " +
        "updates to existing resources require applyUpdates: true. Nothing is ever deleted, except to roll back this run's own " +
        "creates on failure. Re-running a fully applied plan makes no changes. This tool changes configuration; confirm with the user first. Not for incident response.",
      inputSchema,
      annotations: {
        title: "Apply a reviewed monitoring plan",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) => {
      const { planHash, mode, applyUpdates, rollbackOnFailure, ...desired } = args as Record<string, unknown> & {
        planHash: string;
        mode: "apply" | "dry_run";
        applyUpdates: boolean;
        rollbackOnFailure: boolean;
      };
      const envelope = await applyPlan(
        desired,
        { planHash, mode, applyUpdates, rollbackOnFailure },
        invoker,
        {
          executionId: crypto.randomUUID(),
          projectId: session.getProjectId(),
          now: () => new Date(),
          logger: { log: (event) => console.log(JSON.stringify(event)) },
        },
        { planWorkflow, specVersion: manifest.specVersion },
      );
      return present(envelope);
    },
  );
}
