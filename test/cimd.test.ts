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
const PUBLIC = "93.184.216.34";
const serving = (body: unknown, status = 200) => ({
  get: async (_url: URL, address: string) => {
    expect(address).toBe(PUBLIC); // connected to the address that was checked
    return { status, body: typeof body === "string" ? body : JSON.stringify(body) };
  },
  resolve: async () => [PUBLIC],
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

  it("rejects an error status, a redirect and a failed connection", async () => {
    await expect(fetchClientMetadataDocument(CLIENT_ID, serving(document(), 404))).rejects.toThrow(/HTTP 404/);
    // Redirects are not followed: a 3xx is just a non-2xx status.
    await expect(fetchClientMetadataDocument(CLIENT_ID, serving("", 302))).rejects.toThrow(/HTTP 302/);
    const failing = { ...serving(document()), get: async () => { throw new Error("ECONNRESET"); } };
    await expect(fetchClientMetadataDocument(CLIENT_ID, failing)).rejects.toThrow(/could not be fetched/);
  });

  it("never connects to a private, loopback, link-local or mapped-private address", async () => {
    let connected = false;
    const guarded = (resolve: () => Promise<string[]>) => ({
      get: async () => {
        connected = true;
        return { status: 200, body: "{}" };
      },
      resolve,
    });
    for (const id of [
      "https://localhost/x",
      "https://app.localhost/x",
      "https://box.internal/x",
      "https://10.0.0.5/x",
      "https://[::1]/x",
      "https://169.254.169.254/latest",
      "https://[::ffff:127.0.0.1]/client.json", // the URL parser spells this ::ffff:7f00:1
      "https://[::ffff:10.0.0.1]/client.json",
      "https://[0:0:0:0:0:ffff:a9fe:a9fe]/client.json", // 169.254.169.254, mapped and written out
      "https://[64:ff9b::7f00:1]/client.json", // NAT64 of 127.0.0.1
      "https://[fe80::1]/client.json",
      "https://[fd00::1]/client.json",
    ]) {
      await expect(fetchClientMetadataDocument(id, guarded(async () => [PUBLIC])), id).rejects.toThrow(/not public/);
    }
    // A public name whose answers include a private address (DNS pointing inwards), or that does not resolve at all.
    for (const answers of [[PUBLIC, "192.168.1.1"], [PUBLIC, "::ffff:7f00:1"], ["::ffff:10.1.1.1"], []]) {
      await expect(fetchClientMetadataDocument(CLIENT_ID, guarded(async () => answers)), answers.join()).rejects.toThrow(/not public/);
    }
    expect(connected).toBe(false);
  });

  it("connects to the address it checked, not to whatever the name resolves to next", async () => {
    let answers = 0;
    const resolve = async () => (answers++ === 0 ? [PUBLIC] : ["127.0.0.1"]); // a rebinding name
    const seen: string[] = [];
    const get = async (url: URL, address: string) => {
      seen.push(address);
      expect(url.hostname).toBe("client.example"); // the name is kept for TLS and the Host header
      return { status: 200, body: JSON.stringify(document()) };
    };
    await fetchClientMetadataDocument(CLIENT_ID, { resolve, get });
    expect(seen).toEqual([PUBLIC]);
  });

  it("classifies addresses", () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.0.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "::1", "::", "0:0:0:0:0:0:0:1", "fc00::1", "fd12::1", "fe80::1", "ff02::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "::FFFF:C0A8:1", "0:0:0:0:0:ffff:a9fe:a9fe", "64:ff9b::a00:1", "64:ff9b::10.0.0.1", "not-an-address", "1:2:3:4:5:6:7:8:9"]) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
    for (const ip of ["93.184.216.34", "8.8.8.8", "172.32.0.1", "100.128.0.1", "2606:4700::1111", "::ffff:8.8.8.8", "::ffff:808:808", "64:ff9b::808:808"]) {
      expect(isPrivateAddress(ip), ip).toBe(false);
    }
  });
});
