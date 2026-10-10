import { McpAgent } from "agents/mcp";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Env, Props, SessionState } from "../types";
import { ApiClient, type TokenHolder } from "../api/client";
import { registerCoreTools } from "./coreTools";
import { registerDiscoveryTools } from "./discoveryTools";
import { registerWorkflowTools } from "./workflowTools";

export const SERVER_VERSION = "0.4.0";
import { registerApplyTools } from "./applyTools";

/**
 * One Durable Object per MCP session. `this.props` carries the authenticated
 * user + upstream Auth0 tokens (from the OAuth grant); `this.state` holds the
 * selected project. This is the only layer that knows about MCP and DOs.
 */
export class ApimMcpAgent extends McpAgent<Env, SessionState, Props> {
  server = new McpServer({
    name: "apicontext-mcp",
    version: SERVER_VERSION,
    title: "APIcontext",
    websiteUrl: "https://apicontext.com",
    icons: [{ src: `${this.env?.MCP_SERVER_HOST ?? "https://mcp-qc.apicontext.com"}/icon.svg`, mimeType: "image/svg+xml", sizes: ["any"] }],
  });
  initialState: SessionState = {};

  async init(): Promise<void> {
    const props = this.props!;
    // Prefer tokens persisted after a refresh (newer than the grant's) so a
    // restarted Durable Object does not reuse a rotated refresh token.
    const stored = this.state?.tokens;
    const tokens: TokenHolder =
      stored && stored.expiresAt > props.expiresAt
        ? { ...stored }
        : { accessToken: props.accessToken, refreshToken: props.refreshToken, expiresAt: props.expiresAt };
    const api = new ApiClient(this.env, tokens, (t) => this.setState({ ...this.state, tokens: { ...t } }));
    registerCoreTools(this.server, this, api);
    registerWorkflowTools(this.server, this, api);
    registerApplyTools(this.server, this, api);
    registerDiscoveryTools(this.server);
  }

  get user(): { userId: string; email?: string; name?: string } {
    const p = this.props!;
    return { userId: p.userId, email: p.email, name: p.name };
  }

  getProjectId(): string | undefined {
    return this.state?.projectId;
  }

  setProject(projectId: string, projectName?: string): void {
    this.setState({ ...this.state, projectId, projectName });
  }
}
