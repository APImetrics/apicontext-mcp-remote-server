import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, globalAgent, type Server } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pinnedGet, pinnedLookup } from "../src/auth/cimd";

/**
 * The pinned HTTPS GET against a real TLS server: the URL names a host that
 * does not resolve, the connection is made to 127.0.0.1, and the certificate
 * (self-signed here, trusted only by this process for the test) must still be
 * checked against the URL's host name. Needs openssl to mint the certificate;
 * the round trip is skipped without it.
 */
const HOST = "doc.example";
let server: Server | undefined;
let port = 0;
let dir: string | undefined;
let savedCa: unknown;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "cimd-"));
  try {
    execFileSync(
      "openssl",
      ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", `/CN=${HOST}`, "-addext", `subjectAltName=DNS:${HOST}`, "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem")],
      { stdio: "ignore" },
    );
  } catch {
    return; // no openssl: the round-trip test is skipped
  }
  const cert = readFileSync(join(dir, "cert.pem"));
  savedCa = globalAgent.options.ca;
  globalAgent.options.ca = [cert];
  server = createServer({ key: readFileSync(join(dir, "key.pem")), cert }, (req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ path: req.url, host: req.headers.host }));
  });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  port = (server.address() as { port: number }).port;
});

afterAll(async () => {
  if (server) {
    globalAgent.options.ca = savedCa as typeof globalAgent.options.ca;
    await new Promise((r) => server!.close(r));
  }
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("pinned HTTPS fetch", () => {
  it("answers a lookup in whichever shape the socket asks for", () => {
    const lookup = pinnedLookup("93.184.216.34");
    const answers: unknown[] = [];
    lookup("anything.example", { all: true }, (...a: unknown[]) => answers.push(a));
    lookup("anything.example", { all: false }, (...a: unknown[]) => answers.push(a));
    expect(answers).toEqual([
      [null, [{ address: "93.184.216.34", family: 4 }]],
      [null, "93.184.216.34", 4],
    ]);
    const six: unknown[] = [];
    pinnedLookup("2606:4700::1111")("x.example", { all: true }, (...a: unknown[]) => six.push(a));
    expect(six).toEqual([[null, [{ address: "2606:4700::1111", family: 6 }]]]);
  });

  it("connects to the pinned address with the URL's host name for TLS and Host", async ({ skip }) => {
    if (!server) skip();
    const res = await pinnedGet(new URL(`https://${HOST}:${port}/mcp-client.json`), "127.0.0.1");
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ path: "/mcp-client.json", host: `${HOST}:${port}` });
  });

  it("refuses a certificate that is not for the URL's host name", async ({ skip }) => {
    if (!server) skip();
    await expect(pinnedGet(new URL(`https://other.example:${port}/mcp-client.json`), "127.0.0.1")).rejects.toThrow(/altnames|ERR_TLS/);
  });
});
