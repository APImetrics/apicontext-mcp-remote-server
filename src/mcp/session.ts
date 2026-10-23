import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Env, GrantState, Props } from "../types";
import type { GrantRecord } from "../store/types";
import type { ApimOAuthProvider } from "../auth/provider";
import { ApiClient, type TokenHolder } from "../api/client";
import { registerCoreTools } from "./coreTools";
import { registerDiscoveryTools } from "./discoveryTools";
import { registerWorkflowTools } from "./workflowTools";
import { registerApplyTools } from "./applyTools";

export const SERVER_VERSION = "0.5.0";

/** What the session tools need from a session (src/mcp/coreTools.ts). */
export interface CoreSession {
  readonly user: { userId: string; email?: string; name?: string };
  getProjectId(): string | undefined;
  getProjectName(): string | undefined;
  setProject(projectId: string, projectName?: string): void;
}

/**
 * One MCP session: an McpServer with the tools registered for one grant. The
 * selected project and refreshed upstream tokens are written through to the
 * grant, so a later session on the same grant (after a restart, or from a
 * second client window) starts where this one left off, and a rotated Auth0
 * refresh token is never reused. This is the only layer that knows about MCP.
 */
export class McpSession implements CoreSession {
  readonly server: McpServer;
  private state: GrantState;

  constructor(
    env: Env,
    private readonly provider: ApimOAuthProvider,
    private readonly grantId: string,
    grant: GrantRecord,
    private readonly props: Props,
  ) {
    this.state = { ...grant.state };
    this.server = new McpServer({
      name: "apicontext-mcp",
      version: SERVER_VERSION,
      title: "APIcontext",
      websiteUrl: "https://apicontext.com",
      icons: [{ src: `${env.MCP_SERVER_HOST}/icon.svg`, mimeType: "image/svg+xml", sizes: ["any"] }],
    });

    const tokens: TokenHolder = { accessToken: props.accessToken, refreshToken: props.refreshToken, expiresAt: props.expiresAt };
    const api = new ApiClient(env, tokens, (t) => {
      void provider
        .saveProps(grantId, { ...props, accessToken: t.accessToken, refreshToken: t.refreshToken, expiresAt: t.expiresAt })
        .catch((e) => console.error(JSON.stringify({ event: "persist_tokens_failed", message: String(e) })));
    });
    registerCoreTools(this.server, this, api);
    registerWorkflowTools(this.server, this, api);
    registerApplyTools(this.server, this, api);
    registerDiscoveryTools(this.server);
  }

  get user(): { userId: string; email?: string; name?: string } {
    return { userId: this.props.userId, email: this.props.email, name: this.props.name };
  }

  getProjectId(): string | undefined {
    return this.state.projectId;
  }

  getProjectName(): string | undefined {
    return this.state.projectName;
  }

  setProject(projectId: string, projectName?: string): void {
    this.state = { ...this.state, projectId, projectName };
    void this.provider
      .saveState(this.grantId, this.state)
      .catch((e) => console.error(JSON.stringify({ event: "persist_state_failed", message: String(e) })));
  }
}
