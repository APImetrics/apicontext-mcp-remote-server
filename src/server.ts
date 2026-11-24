import { randomUUID } from "node:crypto";
import express, { Router, type Request, type Response } from "express";
import { createOAuthMetadata, getOAuthProtectedResourceMetadataUrl, mcpAuthMetadataRouter } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { authorizationHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/authorize.js";
import { tokenHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/token.js";
import { clientRegistrationHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/register.js";
import { revocationHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/revoke.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { loadConfig, type Config } from "./config";
import { ApimOAuthProvider } from "./auth/provider";
import { authRouter } from "./auth/handler";
import { GrantTokenRegistry, McpSession } from "./mcp/session";
import type { Store } from "./store/types";
import { createMemoryStore } from "./store/memory";
import { createFirestoreStore } from "./store/firestore";
import type { CimdDeps } from "./auth/cimd";

/**
 * The HTTP server. The OAuth endpoints and metadata are the MCP SDK's handlers,
 * driven by ApimOAuthProvider; /mcp is the streamable HTTP transport, one
 * stateful transport (and McpSession) per MCP session, kept in memory and
 * dropped when the client ends the session or it goes idle.
 *
 * The server answers on every origin in config.serverOrigins (e.g. mcp.apimetrics.io and mcp.apicontext.com), each a
 * complete authorization server and MCP endpoint of its own: its own issuer, metadata, /mcp resource and Auth0
 * callback, with no redirect between them. The Host header picks the origin; any other host is refused (421).
 */
export function createApp(config: Config, store: Store, deps: { cimd?: CimdDeps } = {}): express.Express {
  const app = express();
  app.set("trust proxy", config.trustProxyHops);
  app.disable("x-powered-by");

  interface LiveSession {
    transport: StreamableHTTPServerTransport;
    session: McpSession;
    /** The grant whose token opened the session; only that grant's tokens may use it. */
    grantId: string;
    /** The origin it was opened on; it is not reachable from another. */
    origin: string;
    lastSeen: number;
  }
  const sessions = new Map<string, LiveSession>();
  const tokenRegistry = new GrantTokenRegistry();
  const drop = (id: string): void => {
    const s = sessions.get(id);
    if (!s) return;
    sessions.delete(id);
    for (const other of sessions.values()) if (other.grantId === s.grantId) return;
    tokenRegistry.release(s.grantId);
  };
  const notFound = (res: Response): void => {
    res.status(404).json({ jsonrpc: "2.0", error: { code: -32001, message: "Session not found" }, id: null });
  };

  /** Everything served on one origin. The session table is shared, but a session only answers on its own origin. */
  const originRouter = (origin: string): Router => {
    const provider = new ApimOAuthProvider(config, store, deps, origin);
    const issuer = new URL(origin);
    const mcpUrl = new URL("/mcp", origin);
    const r = Router();

    // The same endpoints the SDK's mcpAuthRouter installs, composed here because the metadata has to say that a
    // client_id may be a metadata document URL (SEP-991): clients only use one when the server advertises it.
    const serviceDocumentationUrl = new URL("/privacy", origin);
    const oauthMetadata = {
      ...createOAuthMetadata({ provider, issuerUrl: issuer, serviceDocumentationUrl }),
      client_id_metadata_document_supported: true,
    };
    r.use("/authorize", authorizationHandler({ provider }));
    r.use("/token", tokenHandler({ provider }));
    r.use("/register", clientRegistrationHandler({ clientsStore: provider.clientsStore }));
    r.use("/revoke", revocationHandler({ provider }));
    r.use(mcpAuthMetadataRouter({ oauthMetadata, resourceServerUrl: mcpUrl, resourceName: "APIcontext MCP", serviceDocumentationUrl }));
    r.use(authRouter(provider));

    const bearer = requireBearerAuth({ verifier: provider, resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(mcpUrl) });

    r.all("/mcp", express.json({ limit: "4mb" }), bearer, async (req: Request, res: Response) => {
      const grantId = req.auth?.extra?.grantId;
      const sessionId = req.header("mcp-session-id");
      const existing = sessionId ? sessions.get(sessionId) : undefined;
      if (existing) {
        // A session belongs to the grant that opened it, on the origin it was opened on. Anyone else gets the same
        // answer as for a session that does not exist, so a session id reveals nothing to anyone else.
        if (existing.grantId !== grantId || existing.origin !== provider.origin) {
          notFound(res);
          return;
        }
        existing.lastSeen = Date.now();
        await existing.transport.handleRequest(req, res, req.body);
        return;
      }
      if (sessionId) {
        // Unknown or expired session (perhaps another instance's, or lost in a restart): the client re-initializes.
        notFound(res);
        return;
      }
      if (req.method !== "POST") {
        res.status(400).json({ jsonrpc: "2.0", error: { code: -32000, message: "Mcp-Session-Id header required" }, id: null });
        return;
      }

      const loaded = typeof grantId === "string" ? await provider.loadGrant(grantId) : undefined;
      if (!loaded || typeof grantId !== "string") {
        res.status(401).json({ jsonrpc: "2.0", error: { code: -32001, message: "Grant no longer exists; sign in again" }, id: null });
        return;
      }

      const session = new McpSession(config, provider, grantId, loaded.grant, loaded.props, tokenRegistry.acquire(grantId, loaded.props));
      const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => {
          sessions.set(id, { transport, session, grantId, origin: provider.origin, lastSeen: Date.now() });
        },
        onsessionclosed: (id) => {
          drop(id);
        },
      });
      transport.onclose = () => {
        if (transport.sessionId) drop(transport.sessionId);
      };
      await session.server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    });

    return r;
  };

  const byHost = new Map(config.serverOrigins.map((origin) => [new URL(origin).host, originRouter(origin)]));

  // Answers on any host: whatever checks liveness may not name one of ours.
  app.get("/healthz", (_req, res) => {
    res.type("text").send("ok");
  });

  app.use((req, res, next) => {
    const router = byHost.get(requestHost(req) ?? "");
    if (!router) {
      res.status(421).type("text").send("This server does not answer for that host name");
      return;
    }
    router(req, res, next);
  });

  // Drop sessions nobody has used for a while, so a long-running instance does not accumulate them.
  const idleMs = 60 * 60 * 1000;
  const sweeper = setInterval(() => {
    const cutoff = Date.now() - idleMs;
    for (const [id, s] of sessions) {
      if (s.lastSeen < cutoff) {
        drop(id);
        void s.transport.close();
      }
    }
  }, 5 * 60 * 1000);
  sweeper.unref();

  return app;
}

/**
 * The host the client asked for, normalized as URL.host is (lower case, default port dropped), from the Host header.
 * Google's load balancer and Cloud Run pass Host through unchanged. X-Forwarded-Host is deliberately not read: a
 * client can set it, and the load balancer passes it on as sent.
 */
export function requestHost(req: Request): string | undefined {
  const host = req.headers.host;
  if (!host || !/^[A-Za-z0-9.:[\]-]+$/.test(host)) return undefined;
  try {
    const u = new URL(`http://${host}`);
    return u.port === "443" ? u.hostname : u.host;
  } catch {
    return undefined;
  }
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
    console.log(JSON.stringify({ event: "listening", port: config.port, hosts: config.serverOrigins, store: config.store }));
  });
}
