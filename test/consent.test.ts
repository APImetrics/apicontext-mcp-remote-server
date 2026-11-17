import { describe, expect, it } from "vitest";
import express, { type Request, type Response } from "express";
import type { AddressInfo } from "node:net";
import { clearBinding, describeRedirect, newBinding, readBinding, setBinding } from "../src/auth/consent";

const binding = { value: "a".repeat(43), key: "k".repeat(16) };
const fakeReq = (cookie?: string) => ({ headers: cookie === undefined ? {} : { cookie } }) as Request;

/** The Set-Cookie headers express writes for `fn`. */
async function setCookies(fn: (res: Response) => void): Promise<string[]> {
  const app = express();
  app.get("/", (_req, res) => {
    fn(res);
    res.end();
  });
  const server = app.listen(0);
  try {
    const res = await fetch(`http://localhost:${(server.address() as AddressInfo).port}/`);
    return res.headers.getSetCookie();
  } finally {
    server.close();
  }
}

describe("login binding cookie", () => {
  it("is named for its login, and __Host- prefixed and Secure when the server is served over HTTPS", async () => {
    const [set] = await setCookies((res) => setBinding(res, binding, true));
    expect(set.startsWith(`__Host-mcp_login_${binding.key}=${binding.value}; `)).toBe(true);
    for (const attr of ["Max-Age=600", "Path=/", "HttpOnly", "Secure", "SameSite=Lax"]) expect(set.split("; ")).toContain(attr);
    expect(readBinding(fakeReq(`other=1; __Host-mcp_login_${binding.key}=${binding.value}`), binding.key, true)).toBe(binding.value);
    // The unprefixed name, which anyone able to set a cookie on a sibling domain could plant, is not read over HTTPS.
    expect(readBinding(fakeReq(`mcp_login_${binding.key}=${binding.value}`), binding.key, true)).toBeUndefined();
    // Another login's cookie is not this one's.
    expect(readBinding(fakeReq(`__Host-mcp_login_${"j".repeat(16)}=${binding.value}`), binding.key, true)).toBeUndefined();
  });

  it("is removed with the same name and attributes, as a __Host- cookie must be", async () => {
    const [cleared] = await setCookies((res) => clearBinding(res, binding.key, true));
    expect(cleared.startsWith(`__Host-mcp_login_${binding.key}=; `)).toBe(true);
    for (const attr of ["Path=/", "HttpOnly", "Secure", "SameSite=Lax", "Expires=Thu, 01 Jan 1970 00:00:00 GMT"]) expect(cleared.split("; ")).toContain(attr);
  });

  it("ignores a missing or malformed cookie", () => {
    expect(readBinding(fakeReq(), binding.key, false)).toBeUndefined();
    expect(readBinding(fakeReq(`mcp_login_${binding.key}=short`), binding.key, false)).toBeUndefined();
    expect(readBinding(fakeReq(`mcp_login_${binding.key}=${"!".repeat(43)}`), binding.key, false)).toBeUndefined();
  });

  it("is new for every login", () => {
    const [a, b] = [newBinding(), newBinding()];
    expect(a.key).toMatch(/^[\w-]{16}$/);
    expect(a.value).toMatch(/^[\w-]{43}$/);
    expect(a.key).not.toBe(b.key);
    expect(a.value).not.toBe(b.value);
  });
});

describe("the destination the consent page names", () => {
  it("shows an https redirect's host", () => {
    expect(describeRedirect("https://claude.ai/api/mcp/auth_callback?x=1")).toBe("claude.ai");
  });
  it("calls only loopback addresses an app on this computer", () => {
    expect(describeRedirect("http://127.0.0.1:33418/cb")).toBe("127.0.0.1:33418 (an app on this computer)");
    expect(describeRedirect("http://localhost:9999/cb")).toBe("localhost:9999 (an app on this computer)");
    expect(describeRedirect("http://attacker.example/cb")).toBe("http://attacker.example");
  });
  it("shows a redirect with no host in full", () => {
    expect(describeRedirect("com.example.app:/oauth/cb")).toBe("com.example.app:/oauth/cb");
  });
});
