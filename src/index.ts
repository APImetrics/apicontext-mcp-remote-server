import OAuthProvider from "@cloudflare/workers-oauth-provider";
import { ApimMcpAgent } from "./mcp/agent";
import { authApp } from "./auth/handler";

// Durable Object class must be exported from the Worker entrypoint.
export { ApimMcpAgent };

/**
 * The Worker is the OAuth 2.1 authorization server for MCP clients (it handles
 * Dynamic Client Registration, PKCE and token issuance) and delegates login to
 * Auth0. Upstream Auth0 tokens live in the encrypted grant props; the API
 * client refreshes them lazily when they expire, so sessions persist without a
 * new login (see src/api/client.ts).
 */
export default new OAuthProvider({
  apiRoute: "/mcp",
  apiHandler: ApimMcpAgent.serve("/mcp"),
  defaultHandler: authApp,
  authorizeEndpoint: "/authorize",
  tokenEndpoint: "/token",
  clientRegistrationEndpoint: "/register",
  // Accept MCP clients identified by a Client ID Metadata Document URL as well
  // as dynamically registered ones (requires global_fetch_strictly_public).
  clientIdMetadataDocumentEnabled: true,
});
