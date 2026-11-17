import { describe, expect, it } from "vitest";
import type { Request, Response } from "express";
import { describeRedirect, newBinding, readBinding, setBinding } from "../src/auth/consent";

const binding = { value: "a".repeat(43), key: "k".repeat(16) };
const fakeRes = () => {
  const headers: string[] = [];
  return { res: { append: (_name: string, v: string) => headers.push(v) } as unknown as Response, headers };
};
const fakeReq = (cookie?: string) => ({ headers: cookie === undefined ? {} : { cookie } }) as Request;

describe("login binding cookie", () => {
  it("is named for its login, and __Host- prefixed and Secure when the server is served over HTTPS", () => {
    const { res, headers } = fakeRes();
    setBinding(res, binding, true);
    expect(headers).toEqual([`__Host-mcp_login_${binding.key}=${binding.value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=600; Secure`]);
    expect(readBinding(fakeReq(`other=1; __Host-mcp_login_${binding.key}=${binding.value}`), binding.key, true)).toBe(binding.value);
    // The unprefixed name, which anyone able to set a cookie on a sibling domain could plant, is not read over HTTPS.
    expect(readBinding(fakeReq(`mcp_login_${binding.key}=${binding.value}`), binding.key, true)).toBeUndefined();
    // Another login's cookie is not this one's.
    expect(readBinding(fakeReq(`__Host-mcp_login_${"j".repeat(16)}=${binding.value}`), binding.key, true)).toBeUndefined();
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
