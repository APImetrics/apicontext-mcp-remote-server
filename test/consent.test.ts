import { describe, expect, it } from "vitest";
import type { Request, Response } from "express";
import { readBinding, setBinding } from "../src/auth/consent";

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
