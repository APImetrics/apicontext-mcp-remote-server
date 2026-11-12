import { describe, expect, it } from "vitest";
import type { Request, Response } from "express";
import { describeRedirect, readBinding, setBinding } from "../src/auth/consent";

const value = "a".repeat(43);
const fakeRes = () => {
  const headers: string[] = [];
  return { res: { append: (_name: string, v: string) => headers.push(v) } as unknown as Response, headers };
};
const fakeReq = (cookie?: string) => ({ headers: cookie === undefined ? {} : { cookie } }) as Request;

describe("login binding cookie", () => {
  it("is __Host- prefixed and Secure when the server is served over HTTPS", () => {
    const { res, headers } = fakeRes();
    setBinding(res, value, true);
    expect(headers).toEqual([`__Host-mcp_login=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=600; Secure`]);
    expect(readBinding(fakeReq(`other=1; __Host-mcp_login=${value}`), true)).toBe(value);
    // The unprefixed name, which anyone able to set a cookie on a sibling domain could plant, is not read over HTTPS.
    expect(readBinding(fakeReq(`mcp_login=${value}`), true)).toBeUndefined();
  });

  it("ignores a missing or malformed cookie", () => {
    expect(readBinding(fakeReq(), false)).toBeUndefined();
    expect(readBinding(fakeReq("mcp_login=short"), false)).toBeUndefined();
    expect(readBinding(fakeReq(`mcp_login=${"!".repeat(43)}`), false)).toBeUndefined();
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
