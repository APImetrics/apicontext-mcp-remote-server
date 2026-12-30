import { existsSync } from "node:fs";
import type { Env } from "./types";

export interface Config extends Env {
  port: number;
  /** "firestore" (default) or "memory" (local development; everything is forgotten on restart). */
  store: "firestore" | "memory";
  /** Firestore database id. Named databases let a project keep its Datastore-mode default database. */
  firestoreDatabase: string;
  /**
   * Every public origin the server answers on: MCP_SERVER_HOST first, then the rest of MCP_SERVER_HOSTS. Each is a
   * complete OAuth authorization server and MCP endpoint of its own (src/server.ts); requests for any other host are
   * refused.
   */
  serverOrigins: string[];
  /** Number of trusted reverse proxies in front of the server (X-Forwarded-For hops). */
  trustProxyHops: number;
}

const REQUIRED: (keyof Env)[] = [
  "AUTH0_DOMAIN",
  "AUTH0_CLIENT_ID",
  "AUTH0_AUDIENCE",
  "API_BASE_URL",
  "MCP_SERVER_HOST",
  "AUTH0_CLIENT_SECRET",
  "GRANT_ENCRYPTION_KEY",
];

/** Read settings from the environment; locally also from a .env file if there is one. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  if (env === process.env && existsSync(".env")) process.loadEnvFile(".env");

  const missing = REQUIRED.filter((k) => !env[k]);
  if (missing.length) throw new Error(`Missing required settings: ${missing.join(", ")}`);
  if (!/^[0-9a-f]{64}$/i.test(env.GRANT_ENCRYPTION_KEY!)) {
    throw new Error("GRANT_ENCRYPTION_KEY must be 32 bytes as hex (openssl rand -hex 32)");
  }
  const store = env.SESSION_STORE ?? "firestore";
  if (store !== "firestore" && store !== "memory") throw new Error(`SESSION_STORE must be "firestore" or "memory", not "${store}"`);

  const canonical = originOf(env.MCP_SERVER_HOST!, "MCP_SERVER_HOST");
  const others = (env.MCP_SERVER_HOSTS ?? "")
    .split(",")
    .map((h) => h.trim())
    .filter(Boolean)
    .map((h) => originOf(h, "MCP_SERVER_HOSTS"));
  const serverOrigins = [...new Set([canonical, ...others])];
  const hosts = serverOrigins.map((o) => hostKey(new URL(o)));
  if (new Set(hosts).size !== hosts.length) throw new Error(`MCP_SERVER_HOSTS names one host twice: ${serverOrigins.join(", ")}`);

  return {
    AUTH0_DOMAIN: env.AUTH0_DOMAIN!,
    AUTH0_CLIENT_ID: env.AUTH0_CLIENT_ID!,
    AUTH0_AUDIENCE: env.AUTH0_AUDIENCE!,
    API_BASE_URL: env.API_BASE_URL!,
    MCP_SERVER_HOST: canonical,
    // The web app and the API share a host unless WEB_APP_URL says otherwise.
    WEB_APP_URL: env.WEB_APP_URL ? originOf(env.WEB_APP_URL, "WEB_APP_URL") : apiOrigin(env.API_BASE_URL!),
    AUTH0_CLIENT_SECRET: env.AUTH0_CLIENT_SECRET!,
    GRANT_ENCRYPTION_KEY: env.GRANT_ENCRYPTION_KEY!,
    serverOrigins,
    port: Number(env.PORT ?? 8080),
    store,
    firestoreDatabase: env.FIRESTORE_DATABASE ?? "(default)",
    // Behind Google's external load balancer and Cloud Run, X-Forwarded-For is "client, load balancer": two hops.
    trustProxyHops: Number(env.TRUST_PROXY_HOPS ?? 2),
  };
}

/**
 * How a host is matched: lower case, and without port 80 or 443 (behind the load balancer the scheme the client used
 * is not known, so either default port means "no port"). The server picks the origin for a request by comparing this
 * for its Host header with this for each origin (src/server.ts). A trailing dot is not removed: a name spelled with
 * one would be refused later anyway (the consent form's Origin, the RFC 8707 resource), so it is refused up front.
 */
export function hostKey(u: URL): string {
  const hostname = u.hostname;
  return u.port === "" || u.port === "80" || u.port === "443" ? hostname : `${hostname}:${u.port}`;
}

/** The origin of API_BASE_URL, which may carry a path, as the default web app origin. */
function apiOrigin(value: string): string {
  let u: URL | undefined;
  try {
    u = new URL(value);
  } catch {
    u = undefined;
  }
  if (!u || (u.protocol !== "https:" && u.protocol !== "http:")) throw new Error(`API_BASE_URL: "${value}" is not an http(s) URL`);
  return u.origin;
}

/** An http(s) origin, written as one ("https://host[:port]", a trailing slash allowed); anything more is an error. */
function originOf(value: string, setting: string): string {
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    throw new Error(`${setting}: "${value}" is not a URL`);
  }
  if ((u.protocol !== "https:" && u.protocol !== "http:") || u.username || u.password || u.search || u.hash || u.pathname !== "/") {
    throw new Error(`${setting}: "${value}" must be an origin such as https://mcp.example.com, with no path`);
  }
  return u.origin;
}
