import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Env, GrantState, Props } from "../types";
import type { GrantRecord } from "../store/types";
import type { ApimOAuthProvider } from "../auth/provider";
import { ApiClient, type TokenHolder } from "../api/client";
import { registerCoreTools } from "./coreTools";
import { registerDiscoveryTools } from "./discoveryTools";
import { registerWorkflowTools } from "./workflowTools";
import { registerApplyTools } from "./applyTools";

/**
 * Most array elements and object members one tools/call's arguments may hold, counted before any schema runs, so a
 * huge payload is refused cheaply rather than validated element by element. The largest real input, a full
 * brand_market_monitoring_setup plan (20 markets of 10 journeys), is about 900; a few lists of 1,000 ids stay well
 * within it too.
 */
export const MAX_TOOL_INPUT_ELEMENTS = 5_000;

export const SERVER_VERSION = "0.5.0";

/** What the session tools need from a session (src/mcp/coreTools.ts). */
export interface CoreSession {
  readonly user: { userId: string; email?: string; name?: string };
  getProjectId(): string | undefined;
  getProjectName(): string | undefined;
  /** Resolves once the selection is saved on the grant; rejects, leaving the selection unchanged, if it cannot be. */
  setProject(projectId: string, projectName?: string): Promise<void>;
}

/** How long a released token holder whose refreshed tokens could not be saved is kept for a reconnect to pick up. */
export const UNSAVED_HOLDER_GRACE_MS = 60 * 60 * 1000;

/**
 * The upstream token holders of the grants with live sessions in this process,
 * one per grant. Sessions on the same grant share a holder, so a refresh by
 * one is seen by the others and only one refresh runs at a time (ApiClient).
 *
 * Holders are reference-counted: every acquire (a session, or an initialize
 * still being answered) is matched by exactly one release, and a holder can
 * only be forgotten once nothing holds it. Even then it is kept while a
 * refresh is running on it or its result is unsaved: the rotated Auth0
 * refresh token lives only in the holder until then, and a new holder built
 * from the stored props would present the old one again, which Auth0 can
 * treat as reuse and revoke. It is forgotten once the refresh has finished and
 * been saved; one whose save failed is kept for UNSAVED_HOLDER_GRACE_MS for a
 * reconnect to pick up and retry the save, then dropped.
 */
export class GrantTokenRegistry {
  private readonly entries = new Map<string, { holder: TokenHolder; refs: number; generation: number }>();

  /** The holder for a grant, created from (or, if the stored tokens are newer, updated with) the grant's props. */
  acquire(grantId: string, props: Props): TokenHolder {
    const stored = { accessToken: props.accessToken, refreshToken: props.refreshToken, expiresAt: props.expiresAt };
    const entry = this.entries.get(grantId);
    if (!entry) {
      this.entries.set(grantId, { holder: stored, refs: 1, generation: 0 });
      return stored;
    }
    if (stored.expiresAt > entry.holder.expiresAt) Object.assign(entry.holder, stored, { unsaved: false });
    entry.refs++;
    entry.generation++; // any pending check from an earlier release is now stale
    return entry.holder;
  }

  /** Give back one acquire. When nothing holds the grant's holder any more, it is forgotten as soon as that is safe. */
  release(grantId: string): void {
    const entry = this.entries.get(grantId);
    if (!entry || entry.refs === 0) return;
    entry.refs--;
    if (entry.refs === 0) this.forgetWhenSafe(grantId, entry, entry.generation);
  }

  /** Whether the registry still keeps a holder for the grant. */
  holds(grantId: string): boolean {
    return this.entries.has(grantId);
  }

  private forgetWhenSafe(
    grantId: string,
    entry: { holder: TokenHolder; refs: number; generation: number },
    generation: number,
    graceOver = false,
  ): void {
    // Reacquired since (refs, generation) or already gone: this check belongs to an earlier release.
    if (this.entries.get(grantId) !== entry || entry.refs > 0 || entry.generation !== generation) return;
    const { holder } = entry;
    if (holder.refreshing) {
      // Checked again once the refresh, and its save, have finished (ApiClient clears `refreshing` after both).
      void holder.refreshing.then(() => setImmediate(() => this.forgetWhenSafe(grantId, entry, generation, graceOver)));
      return;
    }
    if (holder.unsaved && !graceOver) {
      setTimeout(() => this.forgetWhenSafe(grantId, entry, generation, true), UNSAVED_HOLDER_GRACE_MS).unref();
      return;
    }
    this.entries.delete(grantId);
  }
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
  readonly webAppUrl?: string;
  private state: GrantState;

  constructor(
    env: Env,
    private readonly provider: ApimOAuthProvider,
    private readonly grantId: string,
    grant: GrantRecord,
    private readonly props: Props,
    tokens: TokenHolder,
  ) {
    this.state = { ...grant.state };
    this.webAppUrl = env.WEB_APP_URL;
    this.server = new McpServer({
      name: "apicontext-mcp",
      version: SERVER_VERSION,
      title: "APIContext",
      websiteUrl: "https://apicontext.com",
      // On the origin the session was opened on, which is where the client already connects.
      icons: [{ src: `${provider.origin}/icon.png`, mimeType: "image/png", sizes: ["400x400"] }],
    }, { maxToolInputElements: MAX_TOOL_INPUT_ELEMENTS });

    const api = new ApiClient(env, tokens, {
      persist: (t) => provider.saveProps(grantId, { ...props, accessToken: t.accessToken, refreshToken: t.refreshToken, expiresAt: t.expiresAt }),
      reload: async () => {
        const loaded = await provider.loadGrant(grantId);
        if (!loaded) return undefined;
        const { accessToken, refreshToken, expiresAt } = loaded.props;
        return { accessToken, refreshToken, expiresAt };
      },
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

  async setProject(projectId: string, projectName?: string): Promise<void> {
    const state = { ...this.state, projectId, projectName };
    await this.provider.saveState(this.grantId, state);
    this.state = state;
  }
}
