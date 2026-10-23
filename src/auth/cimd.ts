import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { OAuthClientMetadataSchema, type OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js";

/**
 * Client ID Metadata Documents (SEP-991): an MCP client may use an HTTPS URL
 * as its client_id, and the document at that URL is its registration. This
 * fetches and validates one. The URL is chosen by whoever is calling
 * /authorize, so the fetch is guarded against reaching anything private:
 * HTTPS only, no redirects, no loopback, link-local or private addresses, a
 * size cap and a timeout. (The address check and the connection are separate
 * lookups, so a name that changes its answer between them is not caught.)
 */
export interface CimdDeps {
  fetch?: typeof fetch;
  /** Every address a host name resolves to; defaults to the system resolver. */
  resolve?: (hostname: string) => Promise<string[]>;
}

export class CimdError extends Error {}

const MAX_BYTES = 64 * 1024;
const TIMEOUT_MS = 5_000;
/** How long a fetched document is kept as the client's registration before it is fetched again. */
export const CIMD_CACHE_TTL_MS = 60 * 60 * 1000;

/** True for the only shape of client_id that is a metadata document URL: HTTPS, a path below the root, no fragment or credentials. */
export function isClientIdMetadataUrl(clientId: string): boolean {
  let url: URL;
  try {
    url = new URL(clientId);
  } catch {
    return false;
  }
  return url.protocol === "https:" && url.pathname !== "/" && !url.hash && !url.username && !url.password;
}

export async function fetchClientMetadataDocument(clientId: string, deps: CimdDeps = {}): Promise<OAuthClientInformationFull> {
  if (!isClientIdMetadataUrl(clientId)) throw new CimdError("client_id is not a metadata document URL");
  const url = new URL(clientId);
  await assertPublicHost(url.hostname, deps.resolve ?? defaultResolve);

  let res: Response;
  try {
    res = await (deps.fetch ?? globalThis.fetch)(url, {
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { accept: "application/json" },
    });
  } catch (e) {
    throw new CimdError(`metadata document could not be fetched: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (!res.ok) throw new CimdError(`metadata document returned HTTP ${res.status}`);
  const declared = Number(res.headers.get("content-length") ?? "0");
  if (declared > MAX_BYTES) throw new CimdError("metadata document is too large");
  const text = await readLimited(res, MAX_BYTES);

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new CimdError("metadata document is not JSON");
  }
  // client_id is checked on the raw document: the metadata schema does not carry it.
  if ((parsed as { client_id?: unknown })?.client_id !== clientId) throw new CimdError("metadata document client_id does not match its URL");
  const result = OAuthClientMetadataSchema.safeParse(parsed);
  if (!result.success) throw new CimdError("metadata document is not valid client metadata");
  const doc = result.data;
  if (doc.token_endpoint_auth_method && doc.token_endpoint_auth_method !== "none") {
    throw new CimdError("metadata document clients are public: token_endpoint_auth_method must be none");
  }
  if (!doc.redirect_uris.length || !doc.redirect_uris.every(allowedRedirect)) {
    throw new CimdError("metadata document redirect_uris must be https URLs or loopback http URLs");
  }
  return { ...doc, client_id: clientId, token_endpoint_auth_method: "none" };
}

/** A registered redirect: HTTPS, or plain HTTP on the loopback interface for native clients. */
function allowedRedirect(uri: string): boolean {
  try {
    const u = new URL(uri);
    if (u.protocol === "https:") return true;
    return u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "[::1]");
  } catch {
    return false;
  }
}

async function defaultResolve(hostname: string): Promise<string[]> {
  return (await lookup(hostname, { all: true })).map((a) => a.address);
}

async function assertPublicHost(hostname: string, resolve: (hostname: string) => Promise<string[]>): Promise<void> {
  const name = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (name === "localhost" || name.endsWith(".localhost") || name.endsWith(".local") || name.endsWith(".internal")) {
    throw new CimdError("metadata document host is not public");
  }
  const addresses = isIP(name) ? [name] : await resolve(name).catch(() => []);
  if (!addresses.length || addresses.some(isPrivateAddress)) throw new CimdError("metadata document host is not public");
}

/** Loopback, link-local, private, carrier-grade NAT, multicast, reserved and unspecified ranges, for IPv4 and IPv6. */
export function isPrivateAddress(ip: string): boolean {
  const v4 = ip.match(/^(?:::ffff:)?(\d+)\.(\d+)\.(\d+)\.(\d+)$/i);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      a >= 224
    );
  }
  const v6 = ip.toLowerCase();
  if (v6 === "::" || v6 === "::1") return true;
  const first = parseInt(v6.split(":")[0] || "0", 16);
  return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || (first & 0xff00) === 0xff00 || v6.startsWith("64:ff9b:");
}

async function readLimited(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new CimdError("metadata document is too large");
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}
