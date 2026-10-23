import { describe, expect, it } from "vitest";
import { fetchClientMetadataDocument, isClientIdMetadataUrl, isPrivateAddress } from "../src/auth/cimd";

const CLIENT_ID = "https://client.example/oauth/mcp-client.json";
const document = (over: Record<string, unknown> = {}) => ({
  client_id: CLIENT_ID,
  client_name: "A client",
  redirect_uris: ["https://client.example/cb", "http://localhost:3000/cb"],
  token_endpoint_auth_method: "none",
  ...over,
});
const serving = (body: unknown, init: ResponseInit = {}) => ({
  fetch: (async () => new Response(typeof body === "string" ? body : JSON.stringify(body), { headers: { "content-type": "application/json" }, ...init })) as typeof fetch,
  resolve: async () => ["93.184.216.34"],
});

describe("client ID metadata documents", () => {
  it("recognises only HTTPS URLs with a path, no fragment and no credentials", () => {
    expect(isClientIdMetadataUrl(CLIENT_ID)).toBe(true);
    expect(isClientIdMetadataUrl("https://client.example/")).toBe(false);
    expect(isClientIdMetadataUrl("http://client.example/mcp-client.json")).toBe(false);
    expect(isClientIdMetadataUrl("https://client.example/x#frag")).toBe(false);
    expect(isClientIdMetadataUrl("https://u:p@client.example/x")).toBe(false);
    expect(isClientIdMetadataUrl("not a url")).toBe(false);
  });

  it("fetches and validates a document, forcing the client to be public", async () => {
    const client = await fetchClientMetadataDocument(CLIENT_ID, serving(document({ token_endpoint_auth_method: undefined })));
    expect(client).toMatchObject({ client_id: CLIENT_ID, client_name: "A client", token_endpoint_auth_method: "none" });
    expect(client.redirect_uris).toEqual(["https://client.example/cb", "http://localhost:3000/cb"]);
  });

  it.each([
    ["a client_id that is not its URL", document({ client_id: "https://client.example/other.json" }), /does not match/],
    ["a confidential auth method", document({ token_endpoint_auth_method: "client_secret_post" }), /must be none/],
    ["a plain-http redirect that is not loopback", document({ redirect_uris: ["http://client.example/cb"] }), /redirect_uris/],
    ["no redirect_uris", document({ redirect_uris: [] }), /redirect_uris/],
    ["something that is not JSON", "<html>", /not JSON/],
  ])("rejects %s", async (_what, body, message) => {
    await expect(fetchClientMetadataDocument(CLIENT_ID, serving(body))).rejects.toThrow(message);
  });

  it("rejects an error status, a redirect and an oversized document", async () => {
    await expect(fetchClientMetadataDocument(CLIENT_ID, serving(document(), { status: 404 }))).rejects.toThrow(/HTTP 404/);
    const redirecting = { ...serving(document()), fetch: (async (_u: unknown, init?: RequestInit) => {
      expect(init?.redirect).toBe("error");
      throw new TypeError("fetch failed: redirect");
    }) as typeof fetch };
    await expect(fetchClientMetadataDocument(CLIENT_ID, redirecting)).rejects.toThrow(/could not be fetched/);
    await expect(fetchClientMetadataDocument(CLIENT_ID, serving("x".repeat(70_000)))).rejects.toThrow(/too large/);
  });

  it("never fetches from a private, loopback or link-local address", async () => {
    let fetched = false;
    const guarded = (resolve: () => Promise<string[]>) => ({
      fetch: (async () => {
        fetched = true;
        return new Response("{}");
      }) as typeof fetch,
      resolve,
    });
    for (const id of ["https://localhost/x", "https://app.localhost/x", "https://box.internal/x", "https://10.0.0.5/x", "https://[::1]/x", "https://169.254.169.254/latest"]) {
      await expect(fetchClientMetadataDocument(id, guarded(async () => ["93.184.216.34"]))).rejects.toThrow(/not public/);
    }
    // A public name whose address is private (DNS pointing inwards), or that does not resolve at all.
    await expect(fetchClientMetadataDocument(CLIENT_ID, guarded(async () => ["93.184.216.34", "192.168.1.1"]))).rejects.toThrow(/not public/);
    await expect(fetchClientMetadataDocument(CLIENT_ID, guarded(async () => []))).rejects.toThrow(/not public/);
    expect(fetched).toBe(false);
  });

  it("classifies addresses", () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.0.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "::1", "::", "fc00::1", "fd12::1", "fe80::1", "ff02::1", "::ffff:127.0.0.1", "64:ff9b::a00:1"]) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
    for (const ip of ["93.184.216.34", "8.8.8.8", "172.32.0.1", "100.128.0.1", "2606:4700::1111", "::ffff:8.8.8.8"]) {
      expect(isPrivateAddress(ip), ip).toBe(false);
    }
  });
});
