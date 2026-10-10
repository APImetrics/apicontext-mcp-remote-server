import type { Env } from "../types";
import { refreshTokens } from "../auth/auth0";
import { TransportError } from "../arazzo/errors";
import type { OperationInvoker, OperationRequest, OperationResponse } from "../arazzo/types";

/** Mutable token holder for one session; refreshed in place when it expires. */
export interface TokenHolder {
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
}

const RETRY_STATUSES = new Set([502, 503, 504]);
const TRANSPORT_RETRIES = 2;

/**
 * APIcontext transport. Mirrors the web app's fetch.js: Bearer auth, the
 * Apimetrics-Project-Id header, and a small retry on gateway errors. Enforces
 * the caller's abort signal and response-size cap. Knows nothing about which
 * workflow (if any) is calling it.
 */
export class ApiClient implements OperationInvoker {
  constructor(
    private readonly env: Env,
    private readonly tokens: TokenHolder,
    /** Called after a successful upstream refresh so the session can persist the newest tokens. */
    private readonly onRefresh?: (tokens: TokenHolder) => void,
  ) {}

  async invoke(req: OperationRequest): Promise<OperationResponse> {
    const url = new URL(req.path, this.env.API_BASE_URL);
    for (const [k, v] of Object.entries(req.query)) url.searchParams.set(k, v);

    const headers: Record<string, string> = {
      ...req.headers,
      authorization: `Bearer ${await this.validToken()}`,
      accept: "application/json",
    };
    if (req.projectId) headers["Apimetrics-Project-Id"] = req.projectId;
    if (req.body !== undefined) headers["content-type"] = "application/json";

    // Only GETs are retried at the transport level: re-sending a POST could
    // repeat a mutation (e.g. run a monitor twice). Workflows own their retries.
    const retries = req.method === "GET" ? TRANSPORT_RETRIES : 0;
    let res: Response | undefined;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        res = await fetch(url.toString(), {
          method: req.method,
          headers,
          body: req.body === undefined ? undefined : JSON.stringify(req.body),
          signal: req.signal,
        });
      } catch (e) {
        if (req.signal.aborted) throw new TransportError("TIMEOUT", "request timed out");
        if (attempt === retries) throw new TransportError("UPSTREAM_ERROR", "network error calling the API");
        continue;
      }
      if (!RETRY_STATUSES.has(res.status) || attempt === retries) break;
      await res.body?.cancel();
    }
    return { status: res!.status, body: await readBody(res!, req.maxResponseBytes, req.signal) };
  }

  private async validToken(): Promise<string> {
    if (this.tokens.expiresAt > Date.now() + 30_000 || !this.tokens.refreshToken) {
      return this.tokens.accessToken;
    }
    let t;
    try {
      t = await refreshTokens(this.env, this.tokens.refreshToken);
    } catch {
      throw new TransportError("UPSTREAM_ERROR", "the sign-in session could not be refreshed; reconnect the MCP client");
    }
    this.tokens.accessToken = t.access_token;
    this.tokens.refreshToken = t.refresh_token ?? this.tokens.refreshToken;
    this.tokens.expiresAt = Date.now() + t.expires_in * 1000;
    this.onRefresh?.({ ...this.tokens });
    return this.tokens.accessToken;
  }
}

/** Read a response body without exceeding maxBytes; parse JSON when declared. */
async function readBody(res: Response, maxBytes: number, signal: AbortSignal): Promise<unknown> {
  const declared = Number(res.headers.get("content-length") ?? "0");
  if (declared > maxBytes) {
    await res.body?.cancel();
    throw new TransportError("RESPONSE_TOO_LARGE", `response of ${declared} bytes exceeds ${maxBytes}`);
  }
  if (!res.body) return undefined;

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new TransportError("RESPONSE_TOO_LARGE", `response exceeds ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
  } catch (e) {
    if (e instanceof TransportError) throw e;
    if (signal.aborted) throw new TransportError("TIMEOUT", "request timed out while reading the response");
    throw new TransportError("UPSTREAM_ERROR", "error reading the API response");
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    bytes.set(c, offset);
    offset += c.byteLength;
  }
  const text = new TextDecoder().decode(bytes);
  if (!text) return undefined;
  if ((res.headers.get("content-type") ?? "").includes("json")) {
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  return text;
}
