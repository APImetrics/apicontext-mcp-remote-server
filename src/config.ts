import { existsSync } from "node:fs";
import type { Env } from "./types";

export interface Config extends Env {
  port: number;
  /** "firestore" (default) or "memory" (local development; everything is forgotten on restart). */
  store: "firestore" | "memory";
  /** Firestore database id. Named databases let a project keep its Datastore-mode default database. */
  firestoreDatabase: string;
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

  return {
    AUTH0_DOMAIN: env.AUTH0_DOMAIN!,
    AUTH0_CLIENT_ID: env.AUTH0_CLIENT_ID!,
    AUTH0_AUDIENCE: env.AUTH0_AUDIENCE!,
    API_BASE_URL: env.API_BASE_URL!,
    MCP_SERVER_HOST: env.MCP_SERVER_HOST!.replace(/\/$/, ""),
    AUTH0_CLIENT_SECRET: env.AUTH0_CLIENT_SECRET!,
    GRANT_ENCRYPTION_KEY: env.GRANT_ENCRYPTION_KEY!,
    port: Number(env.PORT ?? 8080),
    store,
    firestoreDatabase: env.FIRESTORE_DATABASE ?? "(default)",
    // Behind Google's external load balancer and Cloud Run, X-Forwarded-For is "client, load balancer": two hops.
    trustProxyHops: Number(env.TRUST_PROXY_HOPS ?? 2),
  };
}
