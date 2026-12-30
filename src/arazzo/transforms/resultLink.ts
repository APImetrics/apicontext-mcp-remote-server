/** Where a Result can be opened, and which project it belongs to. */

export interface ResultContext {
  /** Origin of the web app; no links without it. */
  webAppUrl?: string;
  /** The selected project and its name. */
  projectId?: string;
  projectName?: string;
}

/**
 * A link that opens one Result in the web app, or null when there is no Result ID or no web app to link to. Built from
 * the server's setting and the ID only. Not for redactText or publicUrl, which take a long ID in a path for a credential.
 */
export function resultUrl(ctx: ResultContext, resultId: unknown): string | null {
  // "." and ".." survive encoding and would open another page.
  if (!ctx.webAppUrl || typeof resultId !== "string" || !resultId || resultId === "." || resultId === "..") return null;
  return `${ctx.webAppUrl}/tests/result/${encodeURIComponent(resultId)}/`;
}

/**
 * The project a Result says it belongs to. The session only knows the selected project's name, so a Result of any other
 * project goes unnamed, and one that does not say gets neither field.
 */
export function resultProject(ctx: ResultContext, projectId: unknown): { projectId?: string; projectName?: string } {
  if (typeof projectId !== "string" || !projectId) return {};
  return projectId === ctx.projectId && ctx.projectName ? { projectId, projectName: ctx.projectName } : { projectId };
}
