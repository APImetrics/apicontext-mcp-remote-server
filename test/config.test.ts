import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config";

const base = {
  AUTH0_DOMAIN: "auth.example",
  AUTH0_CLIENT_ID: "cid",
  AUTH0_AUDIENCE: "https://api.example",
  API_BASE_URL: "https://api.example",
  MCP_SERVER_HOST: "https://mcp.apimetrics.io/",
  AUTH0_CLIENT_SECRET: "s",
  GRANT_ENCRYPTION_KEY: "ab".repeat(32),
};

describe("loadConfig: the origins the server answers on", () => {
  it("is MCP_SERVER_HOST alone when MCP_SERVER_HOSTS is not set", () => {
    const c = loadConfig({ ...base });
    expect(c.MCP_SERVER_HOST).toBe("https://mcp.apimetrics.io");
    expect(c.serverOrigins).toEqual(["https://mcp.apimetrics.io"]);
  });

  it("puts MCP_SERVER_HOST first and adds MCP_SERVER_HOSTS once each", () => {
    const c = loadConfig({ ...base, MCP_SERVER_HOSTS: " https://mcp.apimetrics.io, https://MCP.apicontext.com/ ,https://mcp.apicontext.com" });
    expect(c.serverOrigins).toEqual(["https://mcp.apimetrics.io", "https://mcp.apicontext.com"]);
  });

  it("refuses anything that is not a bare http(s) origin", () => {
    for (const bad of ["mcp.apicontext.com", "https://mcp.apicontext.com/mcp", "ftp://mcp.apicontext.com", "https://u@mcp.apicontext.com", "https://mcp.apicontext.com/?x=1"]) {
      expect(() => loadConfig({ ...base, MCP_SERVER_HOSTS: bad }), bad).toThrow(/MCP_SERVER_HOSTS/);
    }
    expect(() => loadConfig({ ...base, MCP_SERVER_HOST: "https://mcp.apimetrics.io/x" })).toThrow(/MCP_SERVER_HOST/);
  });

  it("refuses one host under two schemes", () => {
    expect(() => loadConfig({ ...base, MCP_SERVER_HOSTS: "http://mcp.apimetrics.io" })).toThrow(/twice/);
    expect(() => loadConfig({ ...base, MCP_SERVER_HOSTS: "http://mcp.apimetrics.io:443" })).toThrow(/twice/);
    expect(loadConfig({ ...base, MCP_SERVER_HOSTS: "https://mcp.apimetrics.io:8443" }).serverOrigins).toHaveLength(2);
  });
});
