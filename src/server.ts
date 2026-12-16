import { randomUUID } from "node:crypto";
import express, { Router, type Request, type Response } from "express";
import { createOAuthMetadata, getOAuthProtectedResourceMetadataUrl, mcpAuthMetadataRouter } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { authorizationHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/authorize.js";
import { tokenHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/token.js";
import { clientRegistrationHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/register.js";
import { revocationHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/revoke.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { rateLimit, type RateLimitRequestHandler } from "express-rate-limit";
import { TooManyRequestsError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { hostKey, loadConfig, type Config } from "./config";
import { ApimOAuthProvider } from "./auth/provider";
import { PRIVACY_POLICY_URL, authRouter } from "./auth/handler";
import { GrantTokenRegistry, McpSession } from "./mcp/session";
import type { Store } from "./store/types";
import { createMemoryStore } from "./store/memory";
import { createFirestoreStore } from "./store/firestore";
import type { CimdDeps } from "./auth/cimd";

/** Live MCP sessions one grant may hold at once in this process (createApp, closeOldestBeyondCap). */
export const MAX_SESSIONS_PER_GRANT = 10;
/** Live MCP sessions the process holds at once, across all grants. */
export const MAX_SESSIONS = 1_000;

/**
 * The HTTP server. The OAuth endpoints and metadata are the MCP SDK's handlers,
 * driven by ApimOAuthProvider; /mcp is the streamable HTTP transport, one
 * stateful transport (and McpSession) per MCP session, kept in memory and
 * dropped when the client ends the session, it goes idle, or the session caps close it (MAX_SESSIONS_PER_GRANT,
 * MAX_SESSIONS).
 *
 * The server answers on every origin in config.serverOrigins (e.g. mcp.apimetrics.io and mcp.apicontext.com), each a
 * complete authorization server and MCP endpoint of its own: its own issuer, metadata, /mcp resource and Auth0
 * callback, with no redirect between them. The Host header picks the origin; any other host is refused (421).
 */
export function createApp(
  config: Config,
  store: Store,
  deps: { cimd?: CimdDeps; sessionCaps?: { perGrant: number; total: number }; tokenRegistry?: GrantTokenRegistry } = {},
): express.Express {
  const caps = deps.sessionCaps ?? { perGrant: MAX_SESSIONS_PER_GRANT, total: MAX_SESSIONS };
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
    /** POSTs on it still being answered: tool calls under way. A session with any is never closed by the caps. */
    calls: number;
    /** GET event streams it holds open. Closed by the caps only after idle sessions, but closable. */
    streams: number;
  }
  const sessions = new Map<string, LiveSession>();
  const tokenRegistry = deps.tokenRegistry ?? new GrantTokenRegistry();
  const drop = (id: string): void => {
    const s = sessions.get(id);
    if (!s) return;
    sessions.delete(id);
    tokenRegistry.release(s.grantId); // the session's own reference: the registry counts them
  };
  /**
   * Live sessions are capped, per grant (MAX_SESSIONS_PER_GRANT) and in all (MAX_SESSIONS): each has its own McpServer
   * and transport, and idle ones are only swept after an hour, so a client that keeps initializing, or a user who keeps
   * signing in (every login is a new grant), would otherwise grow the map without bound. Beyond a cap the least
   * recently used sessions are closed, idle ones before those holding an event stream; their client gets 404 and
   * initializes again. A session with a tool call under way is never closed (an apply cut off part-way would leave its
   * client with neither the result nor the rollback journal): if only such sessions are left, a new initialize is
   * refused instead (roomForSession).
   */
  const closable = (s: LiveSession): boolean => s.calls === 0;
  /**
   * Initializations admitted but not yet in `sessions`, in all and per grant. They count against the caps, so a burst
   * of concurrent initializes cannot all pass before any is counted.
   */
  const pending = { total: 0, byGrant: new Map<string, number>() };
  /**
   * Room for one more session if, after every closable session were closed, live and pending sessions would still be
   * under each cap: a closable session can make room for one newcomer, a busy one for none.
   */
  const roomForSession = (grantId: string): boolean => {
    const all = [...sessions.values()];
    const mine = all.filter((s) => s.grantId === grantId);
    const fits = (live: LiveSession[], waiting: number, cap: number) => live.length + waiting - live.filter(closable).length < cap;
    return fits(mine, pending.byGrant.get(grantId) ?? 0, caps.perGrant) && fits(all, pending.total, caps.total);
  };
  /** Count an admitted initialization as pending; the returned function, called once, stops counting it. */
  const reserve = (grantId: string): (() => void) => {
    pending.total++;
    pending.byGrant.set(grantId, (pending.byGrant.get(grantId) ?? 0) + 1);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      pending.total--;
      const left = (pending.byGrant.get(grantId) ?? 1) - 1;
      if (left) pending.byGrant.set(grantId, left);
      else pending.byGrant.delete(grantId);
    };
  };
  const closeOldestBeyondCap = (grantId: string, keep: string): void => {
    const evict = (candidates: [string, LiveSession][], cap: number): void => {
      const excess = candidates.length - cap;
      if (excess <= 0) return;
      const order = candidates
        .filter(([id, s]) => id !== keep && closable(s))
        .sort(([, a], [, b]) => Number(a.streams > 0) - Number(b.streams > 0) || a.lastSeen - b.lastSeen);
      for (const [id, s] of order.slice(0, excess)) {
        drop(id);
        void s.transport.close();
      }
    };
    evict([...sessions].filter(([, s]) => s.grantId === grantId), caps.perGrant);
    evict([...sessions], caps.total);
  };
  /** Count a request as under way on its session until its response ends, and note when the session was last used. */
  const track = (s: LiveSession, req: Request, res: Response): void => {
    s.lastSeen = Date.now();
    // The client may have gone while the token was checked: then "close" has fired already and would never undo this.
    if (res.writableEnded || res.destroyed) return;
    const kind = req.method === "GET" ? "streams" : "calls";
    s[kind]++;
    res.on("close", () => {
      s[kind]--;
      s.lastSeen = Date.now();
    });
  };
  const notFound = (res: Response): void => {
    res.status(404).json({ jsonrpc: "2.0", error: { code: -32001, message: "Session not found" }, id: null });
  };

  // Per-address rate limits on the OAuth endpoints, the SDK's own figures, kept once for the whole server rather than
  // once per origin (the SDK's handlers would each make their own), so a client gets no more by switching host names.
  const limiter = (windowMs: number, limit: number, what: string): RateLimitRequestHandler =>
    rateLimit({
      windowMs,
      limit,
      standardHeaders: true,
      legacyHeaders: false,
      skip: (req) => req.method === "OPTIONS", // CORS preflights, which the SDK answers before its own limiter
      message: new TooManyRequestsError(`You have exceeded the rate limit for ${what}`).toResponseObject(),
    });
  const limits = {
    "/authorize": limiter(15 * 60 * 1000, 100, "authorization requests"),
    "/token": limiter(15 * 60 * 1000, 50, "token requests"),
    "/register": limiter(60 * 60 * 1000, 20, "client registration requests"),
    "/revoke": limiter(15 * 60 * 1000, 50, "token revocation requests"),
  };
  // The SDK's handlers for these three answer browsers from any origin (cors() with its defaults), but behind their own
  // limiter. Ours runs first, so a 429 would leave without that header and a browser client would see a CORS failure
  // rather than the OAuth error: give it the same header first. (Preflights go on to the SDK's cors(), which answers them.)
  const corsBeforeLimit = (_req: Request, res: Response, next: () => void): void => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    next();
  };
  // The same allowance per address as /authorize, whose page this form is (src/auth/handler.ts).
  const consentLimit = rateLimit({ windowMs: 15 * 60 * 1000, limit: 100, standardHeaders: true, legacyHeaders: false });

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
      // RFC 8414's field for the policy clients should show the user; createOAuthMetadata has no option for it.
      op_policy_uri: PRIVACY_POLICY_URL,
    };
    r.use("/authorize", limits["/authorize"], authorizationHandler({ provider, rateLimit: false }));
    r.use("/token", corsBeforeLimit, limits["/token"], tokenHandler({ provider, rateLimit: false }));
    r.use("/register", corsBeforeLimit, limits["/register"], clientRegistrationHandler({ clientsStore: provider.clientsStore, rateLimit: false }));
    r.use("/revoke", corsBeforeLimit, limits["/revoke"], revocationHandler({ provider, rateLimit: false }));
    r.use(mcpAuthMetadataRouter({ oauthMetadata, resourceServerUrl: mcpUrl, resourceName: "APIContext MCP", serviceDocumentationUrl }));
    r.use(authRouter(provider, consentLimit));

    const bearer = requireBearerAuth({ verifier: provider, resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(mcpUrl) });

    // The token is checked before the body is read: requireBearerAuth needs only the headers, and nobody without a
    // token gets the server to parse (or decompress) a body.
    r.all("/mcp", bearer, express.json({ limit: "4mb" }), async (req: Request, res: Response) => {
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
        track(existing, req, res);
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
      if (!roomForSession(grantId)) {
        // Every session that a new one would replace has a tool call under way; none is closed for it.
        res.status(503).set("retry-after", "5").json({ jsonrpc: "2.0", error: { code: -32000, message: "Too many MCP sessions are busy; try again shortly" }, id: null });
        return;
      }
      // Pending until the session is in `sessions`, or until this request ends without one (a failed initialize).
      const unreserve = reserve(grantId);
      let initialized = false;

      const session = new McpSession(config, provider, grantId, loaded.grant, loaded.props, tokenRegistry.acquire(grantId, loaded.props));
      const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => {
          const live: LiveSession = { transport, session, grantId, origin: provider.origin, lastSeen: Date.now(), calls: 0, streams: 0 };
          sessions.set(id, live);
          initialized = true;
          unreserve();
          track(live, req, res);
          closeOldestBeyondCap(grantId, id);
        },
        onsessionclosed: (id) => {
          drop(id);
        },
      });
      transport.onclose = () => {
        if (transport.sessionId) drop(transport.sessionId);
      };
      try {
        await session.server.connect(transport);
        await transport.handleRequest(req, res, req.body);
      } finally {
        // Settled: the SDK has registered the session (onsessioninitialized, inside handleRequest) or never will.
        // Without one, nothing else gives back the token-holder reference acquired above, or the reservation.
        unreserve();
        if (!initialized) {
          tokenRegistry.release(grantId);
          void transport.close();
        }
      }
    });

    return r;
  };

  const byHost = new Map(config.serverOrigins.map((origin) => [hostKey(new URL(origin)), originRouter(origin)]));

  // Answers on any host: whatever checks liveness may not name one of ours.
  app.get("/healthz", (_req, res) => {
    res.type("text").send("ok");
  });

  app.use((req, res, next) => {
    const router = byHost.get(requestHost(req) ?? "");
    if (!router) {
      // Logged, so that a proxy in front sending a Host of its own (which would refuse everything) is plain to see.
      console.warn(JSON.stringify({ event: "unknown_host", host: String(req.headers.host ?? "").slice(0, 100), path: req.path.slice(0, 100) }));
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
      // Never mid-call. A session holding only an event stream it has not used for an hour is swept; its client
      // reconnects.
      if (s.lastSeen < cutoff && closable(s)) {
        drop(id);
        void s.transport.close();
      }
    }
  }, 5 * 60 * 1000);
  sweeper.unref();

  return app;
}

/**
 * The host the client asked for, from the Host header, normalized as the origins are (hostKey in src/config.ts).
 * Google's load balancer and Cloud Run pass Host through unchanged. X-Forwarded-Host is deliberately not read: a
 * client can set it, and the load balancer passes it on as sent.
 */
export function requestHost(req: Request): string | undefined {
  const host = req.headers.host;
  if (!host || !/^[A-Za-z0-9.:[\]-]+$/.test(host)) return undefined;
  try {
    return hostKey(new URL(`http://${host}`));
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
