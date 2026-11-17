import { lookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { OAuthClientMetadataSchema, type OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js";

/**
 * Client ID Metadata Documents (SEP-991): an MCP client may use an HTTPS URL
 * as its client_id, and the document at that URL is its registration. This
 * fetches and validates one. The URL is chosen by whoever is calling
 * /authorize, so the fetch is guarded against reaching anything private:
 * HTTPS only, no redirects, a size cap and a timeout, and the host's addresses
 * are resolved once, checked, and the connection is made to one of the checked
 * addresses (with the host name kept for TLS and the Host header), so a name
 * cannot answer one address for the check and another for the connection.
 */
export interface CimdDeps {
  /** Every address a host name resolves to; defaults to the system resolver. */
  resolve?: (hostname: string) => Promise<string[]>;
  /** HTTPS GET of `url`, connecting to `address`; defaults to node:https pinned to that address. */
  get?: (url: URL, address: string) => Promise<{ status: number; body: string }>;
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
  const address = await publicAddressOf(url.hostname, deps.resolve ?? defaultResolve);

  let res: { status: number; body: string };
  try {
    res = await (deps.get ?? pinnedGet)(url, address);
  } catch (e) {
    throw new CimdError(`metadata document could not be fetched: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (res.status < 200 || res.status >= 300) throw new CimdError(`metadata document returned HTTP ${res.status}`);

  let parsed: unknown;
  try {
    parsed = JSON.parse(res.body);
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

/** A URL host name on this computer's loopback interface, where a native client listens for its redirect. */
export function isLoopbackHostname(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

/** A registered redirect: HTTPS, or plain HTTP on the loopback interface for native clients. */
function allowedRedirect(uri: string): boolean {
  try {
    const u = new URL(uri);
    if (u.protocol === "https:") return true;
    return u.protocol === "http:" && isLoopbackHostname(u.hostname);
  } catch {
    return false;
  }
}

async function defaultResolve(hostname: string): Promise<string[]> {
  return (await lookup(hostname, { all: true })).map((a) => a.address);
}

/** The address to connect to: the host's own if it is a literal, else the first of its answers, all of which must be public. */
async function publicAddressOf(hostname: string, resolve: (hostname: string) => Promise<string[]>): Promise<string> {
  const name = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (name === "localhost" || name.endsWith(".localhost") || name.endsWith(".local") || name.endsWith(".internal")) {
    throw new CimdError("metadata document host is not public");
  }
  const addresses = isIP(name) ? [name] : await resolve(name).catch(() => []);
  if (!addresses.length || addresses.some(isPrivateAddress)) throw new CimdError("metadata document host is not public");
  return addresses[0];
}

/**
 * A DNS lookup that always answers with `address`, in whichever shape the
 * socket asks for: a list of records when it passes `all: true` (Node's
 * automatic address-family selection does), else a single address and family.
 */
export function pinnedLookup(address: string): LookupFunction {
  const family = isIP(address);
  return (_hostname, options, callback) => {
    if (options.all) (callback as (err: Error | null, addresses: { address: string; family: number }[]) => void)(null, [{ address, family }]);
    else (callback as (err: Error | null, address: string, family: number) => void)(null, address, family);
  };
}

/** GET over HTTPS, connected to `address` but with the URL's host name for SNI, certificate checking and the Host header. */
export function pinnedGet(url: URL, address: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      url,
      {
        method: "GET",
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(TIMEOUT_MS),
        family: isIP(address), // one family, so the socket does not try both and need a list of answers
        lookup: pinnedLookup(address),
      },
      (res) => {
        const declared = Number(res.headers["content-length"] ?? "0");
        if (declared > MAX_BYTES) {
          res.destroy();
          reject(new CimdError("metadata document is too large"));
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total > MAX_BYTES) {
            res.destroy();
            reject(new CimdError("metadata document is too large"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString() }));
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end();
  });
}

/**
 * Loopback, link-local, private, carrier-grade NAT, multicast, reserved and
 * unspecified ranges, for IPv4 and IPv6. IPv6 is expanded first, so an IPv4
 * address embedded in a mapped (::ffff:a.b.c.d, in either spelling) or
 * NAT64 (64:ff9b::/96) address is judged by the IPv4 rules.
 */
export function isPrivateAddress(ip: string): boolean {
  const v4 = ip.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (v4) return isPrivateV4(Number(v4[1]), Number(v4[2]));
  const groups = expandV6(ip);
  if (!groups) return true; // not an address at all: never connect to it
  const embedded = groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff ? groups : groups[0] === 0x64 && groups[1] === 0xff9b && groups.slice(2, 6).every((g) => g === 0) ? groups : undefined;
  if (embedded) return isPrivateV4(groups[6] >> 8, groups[6] & 0xff);
  if (groups.every((g) => g === 0)) return true; // ::
  if (groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1) return true; // ::1
  const first = groups[0];
  return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || (first & 0xff00) === 0xff00;
}

function isPrivateV4(a: number, b: number): boolean {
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

/** The eight 16-bit groups of an IPv6 address, with a trailing dotted IPv4 part folded in; undefined if malformed. */
function expandV6(ip: string): number[] | undefined {
  let text = ip.toLowerCase().replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  const dotted = text.match(/^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (dotted) {
    const [a, b, c, d] = dotted.slice(2).map(Number);
    text = `${dotted[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return undefined;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - head.length - tail.length;
  if (missing < 0 || (halves.length === 1 && missing !== 0)) return undefined;
  const groups = [...head, ...Array<string>(missing).fill("0"), ...tail];
  if (!groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return undefined;
  return groups.map((g) => parseInt(g, 16));
}
