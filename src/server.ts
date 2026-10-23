import { randomUUID } from "node:crypto";
import express, { type Request, type Response } from "express";
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { loadConfig, type Config } from "./config";
import { ApimOAuthProvider } from "./auth/provider";
import { authRouter } from "./auth/handler";
import { McpSession } from "./mcp/session";
import type { Store } from "./store/types";
import { createMemoryStore } from "./store/memory";
import { createFirestoreStore } from "./store/firestore";

/**
 * The HTTP server. OAuth endpoints and metadata come from the MCP SDK's router,
 * driven by ApimOAuthProvider; /mcp is the streamable HTTP transport, one
 * stateful transport (and McpSession) per MCP session, kept in memory and
 * dropped when the client ends the session or it goes idle.
 */
export function createApp(config: Config, store: Store): express.Express {
  const provider = new ApimOAuthProvider(config, store);
  const issuer = new URL(config.MCP_SERVER_HOST);
  const mcpUrl = new URL("/mcp", config.MCP_SERVER_HOST);

  const app = express();
  app.set("trust proxy", config.trustProxyHops);
  app.disable("x-powered-by");

  app.use(
    mcpAuthRouter({
      provider,
      issuerUrl: issuer,
      resourceServerUrl: mcpUrl,
      resourceName: "APIcontext MCP",
      serviceDocumentationUrl: new URL("/privacy", config.MCP_SERVER_HOST),
    }),
  );
  app.use(authRouter(provider));

  const sessions = new Map<string, { transport: StreamableHTTPServerTransport; session: McpSession; lastSeen: number }>();
  const bearer = requireBearerAuth({ verifier: provider, resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(mcpUrl) });

  app.all("/mcp", express.json({ limit: "4mb" }), bearer, async (req: Request, res: Response) => {
    const sessionId = req.header("mcp-session-id");
    const existing = sessionId ? sessions.get(sessionId) : undefined;
    if (existing) {
      existing.lastSeen = Date.now();
      await existing.transport.handleRequest(req, res, req.body);
      return;
    }
    if (sessionId) {
      // Unknown or expired session (perhaps another instance's, or lost in a restart): the client re-initializes.
      res.status(404).json({ jsonrpc: "2.0", error: { code: -32001, message: "Session not found" }, id: null });
      return;
    }
    if (req.method !== "POST") {
      res.status(400).json({ jsonrpc: "2.0", error: { code: -32000, message: "Mcp-Session-Id header required" }, id: null });
      return;
    }

    const grantId = req.auth?.extra?.grantId;
    const loaded = typeof grantId === "string" ? await provider.loadGrant(grantId) : undefined;
    if (!loaded) {
      res.status(401).json({ jsonrpc: "2.0", error: { code: -32001, message: "Grant no longer exists; sign in again" }, id: null });
      return;
    }

    const session = new McpSession(config, provider, grantId as string, loaded.grant, loaded.props);
    const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => {
        sessions.set(id, { transport, session, lastSeen: Date.now() });
      },
      onsessionclosed: (id) => {
        sessions.delete(id);
      },
    });
    transport.onclose = () => {
      if (transport.sessionId) sessions.delete(transport.sessionId);
    };
    await session.server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });

  // Drop sessions nobody has used for a while, so a long-running instance does not accumulate them.
  const idleMs = 60 * 60 * 1000;
  const sweeper = setInterval(() => {
    const cutoff = Date.now() - idleMs;
    for (const [id, s] of sessions) {
      if (s.lastSeen < cutoff) {
        sessions.delete(id);
        void s.transport.close();
      }
    }
  }, 5 * 60 * 1000);
  sweeper.unref();

  return app;
}

export function createStore(config: Config): Store {
  if (config.store === "memory") {
    console.warn("SESSION_STORE=memory: grants and sessions are kept in memory and lost on restart");
    return createMemoryStore();
  }
  return createFirestoreStore({ databaseId: config.firestoreDatabase });
}

// Entry point (Cloud Run, `npm run dev`): not when imported by tests.
if (process.argv[1] && /[\\/]server\.(ts|js)$/.test(process.argv[1])) {
  const config = loadConfig();
  const app = createApp(config, createStore(config));
  app.listen(config.port, () => {
    console.log(JSON.stringify({ event: "listening", port: config.port, host: config.MCP_SERVER_HOST, store: config.store }));
  });
}
