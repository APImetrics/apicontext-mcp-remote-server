import type { Env } from "../types";
import { refreshTokens } from "../auth/auth0";
import { TransportError } from "../arazzo/errors";
import type { OperationInvoker, OperationRequest, OperationResponse } from "../arazzo/types";

/** The upstream (Auth0) tokens as persisted with a grant. */
export interface UpstreamTokens {
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
}

/**
 * Mutable token holder, refreshed in place when the access token expires. One
 * holder is shared by every ApiClient (every MCP session) on the same grant in
 * this process, so a refresh by one is seen by all and the rotated refresh
 * token is never presented twice.
 */
export interface TokenHolder extends UpstreamTokens {
  /** Set while a refresh is in flight: other callers wait for it instead of refreshing as well. */
  refreshing?: Promise<void>;
  /** Set when the last refresh could not be persisted; the next call retries the save before anything else. */
  unsaved?: boolean;
}

export interface RefreshHooks {
  /** Persist the newest tokens. Awaited: a tool call does not succeed before the rotated refresh token is saved. */
  persist?: (tokens: UpstreamTokens) => Promise<void>;
  /** The newest persisted tokens; if another process refreshed since, they are adopted instead of refreshing again. */
  reload?: () => Promise<UpstreamTokens | undefined>;
}

const RETRY_STATUSES = new Set([502, 503, 504]);
const TRANSPORT_RETRIES = 2;

/**
 * APIContext transport. Mirrors the web app's fetch.js: Bearer auth, the
 * Apimetrics-Project-Id header, and a small retry on gateway errors. Enforces
 * the caller's abort signal and response-size cap. Knows nothing about which
 * workflow (if any) is calling it.
 */
export class ApiClient implements OperationInvoker {
  constructor(
    private readonly env: Env,
    private readonly tokens: TokenHolder,
    private readonly hooks: RefreshHooks = {},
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
    // One refresh at a time per holder. Anyone arriving while one is in flight waits for it, including its save:
    // the tokens are rotated in place before they are persisted, and must not be used until they are.
    while (this.tokens.refreshing) await this.tokens.refreshing;
    if (this.usable()) return this.tokens.accessToken;
    const run = this.refresh();
    this.tokens.refreshing = run.then(
      () => undefined,
      () => undefined,
    );
    try {
      await run;
    } finally {
      this.tokens.refreshing = undefined;
    }
    return this.tokens.accessToken;
  }

  /** Fresh for at least another 30 s (or not refreshable at all), and nothing is waiting to be saved. */
  private usable(): boolean {
    const fresh = this.tokens.expiresAt > Date.now() + 30_000 || !this.tokens.refreshToken;
    return fresh && !this.tokens.unsaved;
  }

  private async refresh(): Promise<void> {
    const t = this.tokens;
    if (t.unsaved) await this.persist();
    if (this.usable()) return;
    const latest = await this.hooks.reload?.();
    if (latest && latest.expiresAt > t.expiresAt) {
      Object.assign(t, { accessToken: latest.accessToken, refreshToken: latest.refreshToken, expiresAt: latest.expiresAt, unsaved: false });
      if (this.usable()) return;
    }
    let r;
    try {
      r = await refreshTokens(this.env, t.refreshToken!);
    } catch {
      throw new TransportError("UPSTREAM_ERROR", "the sign-in session could not be refreshed; reconnect the MCP client");
    }
    t.accessToken = r.access_token;
    t.refreshToken = r.refresh_token ?? t.refreshToken;
    t.expiresAt = Date.now() + r.expires_in * 1000;
    await this.persist();
  }

  private async persist(): Promise<void> {
    if (!this.hooks.persist) return;
    const { accessToken, refreshToken, expiresAt } = this.tokens;
    try {
      await this.hooks.persist({ accessToken, refreshToken, expiresAt });
      this.tokens.unsaved = false;
    } catch (e) {
      // The tokens are already rotated upstream, so keep them and try the save again on the next call.
      this.tokens.unsaved = true;
      console.error(JSON.stringify({ event: "persist_tokens_failed", message: e instanceof Error ? e.message : String(e) }));
      throw new TransportError("UPSTREAM_ERROR", "the refreshed sign-in could not be saved; try again");
    }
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
