import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ApiClient } from "../api/client";
import { TransportError } from "../arazzo/errors";
import { DEFAULT_LIMITS } from "../arazzo/limits";
import type { CoreSession } from "./session";

interface ProjectAccess {
  access_level?: string;
  project?: { id?: string; name?: string } | null;
}

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

const text = (obj: unknown, isError = false): ToolResult => ({
  content: [{ type: "text", text: typeof obj === "string" ? obj : JSON.stringify(obj, null, 2) }],
  ...(isError ? { isError } : {}),
});

/** The one API call the core tools make themselves. Exported for scripts/check-spec.ts. */
export const LIST_PROJECTS = { operationId: "list-account-projects", method: "GET", path: "/api/2/account/projects" } as const;

/**
 * Session tools: identity and explicit project selection. Project selection is
 * never implicit — workflows that need a project fail with PROJECT_NOT_SELECTED
 * until select_project has been called.
 */
export function registerCoreTools(server: McpServer, agent: CoreSession, api: ApiClient): void {
  const listProjects = async (): Promise<{ projectId: string; name?: string; accessLevel?: string }[]> => {
    const res = await api.invoke({
      ...LIST_PROJECTS,
      query: {},
      headers: {},
      signal: AbortSignal.timeout(DEFAULT_LIMITS.stepTimeoutMs),
      maxResponseBytes: DEFAULT_LIMITS.maxResponseBytes,
    });
    if (res.status !== 200) throw new Error(`listing projects returned HTTP ${res.status}`);
    const projects = ((res.body as { projects?: ProjectAccess[] })?.projects ?? []).filter((p) => p.project?.id);
    return projects.map((p) => ({ projectId: p.project!.id!, name: p.project!.name, accessLevel: p.access_level }));
  };

  const failure = (e: unknown): ToolResult =>
    text(e instanceof TransportError || e instanceof Error ? `Error: ${e.message}` : "Error: request failed", true);

  server.registerTool(
    "whoami",
    {
      title: "Who am I",
      description: "Return the signed-in APIcontext user and the currently selected project (if any).",
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () =>
      text({
        ...agent.user,
        project: agent.getProjectId() ? { projectId: agent.getProjectId(), name: agent.getProjectName() } : null,
      }),
  );

  server.registerTool(
    "list_projects",
    {
      title: "List projects",
      description: "List the APIcontext projects the signed-in user can access. Use a projectId with select_project.",
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async () => {
      try {
        const selected = agent.getProjectId();
        return text((await listProjects()).map((p) => ({ ...p, selected: p.projectId === selected })));
      } catch (e) {
        return failure(e);
      }
    },
  );

  server.registerTool(
    "select_project",
    {
      title: "Select project",
      description:
        "Set the project that workflow tools run against for the rest of this session. Required before any project-scoped workflow.",
      inputSchema: { projectId: z.string().describe("A projectId from list_projects.") },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ projectId }) => {
      try {
        const match = (await listProjects()).find((p) => p.projectId === projectId);
        if (!match) return text(`Project "${projectId}" was not found or is not accessible. Call list_projects.`, true);
        await agent.setProject(match.projectId, match.name);
        return text(`Active project: ${match.name ?? match.projectId} (${match.projectId}).`);
      } catch (e) {
        return failure(e);
      }
    },
  );
}
