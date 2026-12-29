# mcp-client-core - MCP Client and Skill-Embedded MCP (Core)

Harness-neutral MCP client lifecycle and OAuth. `omo-opencode` uses it through `src/features/skill-mcp-manager/`, `src/features/mcp-oauth/` and `src/cli/mcp-oauth/`. The package root re-exports the `mcp-oauth` and `skill-mcp-manager` barrels. OAuth modules missing from the barrel, such as `scope.ts` and `token-exchange.ts`, are reachable through the `./mcp-oauth/*` subpaths.

## KEY FILES (under `src/`)

| File | Role |
|------|------|
| `skill-mcp-manager/manager.ts` | `SkillMcpManager`: per-session client registry, listTools/callTool/readResource/getPrompt, environment grants |
| `skill-mcp-manager/connection.ts` | `getOrCreateClient()` / `getOrCreateClientWithRetryImpl()`: race-safe connection, dispatch to stdio or HTTP |
| `skill-mcp-manager/connection-type.ts` | Connection-type inference: explicit `type` field > `url` presence > `command` presence |
| `skill-mcp-manager/env-cleaner.ts` | Filters npm/pnpm/yarn config vars (pnpm breakage) and secret-bearing vars from the inherited env of stdio servers |
| `skill-mcp-manager/environment-grant-policy.ts`, `project-env-policy.ts` | Withholds environment names a project-declared server asks for until the user grants them with `/omo-mcp-env-grant` (#10693) |
| `skill-mcp-manager/env-grants-store.ts` | The grant file. Vendored from senpi; `env-grants-store-drift.test.ts` fails when it stops matching the pinned senpi copy |
| `skill-mcp-manager/error-redaction.ts` | Redacts sensitive tokens from error messages (same patterns as env-cleaner) |
| `skill-mcp-manager/stdio-client.ts` | `createStdioClient()`: `StdioClientTransport`, env cleaning, process cleanup registration |
| `skill-mcp-manager/http-client.ts` | `createHttpClient()`: `StreamableHTTPClientTransport` (`SSEClientTransport` for explicit `type: "sse"`), static headers, the OAuth fetch for OAuth servers, URL redaction |
| `skill-mcp-manager/oauth-fetch.ts` | `createOAuthFetch()`: per-request `Authorization` from the provider; 401 refresh then sign-in with the challenge, 403 `insufficient_scope` step-up, each resent once |
| `skill-mcp-manager/parameter-headers.ts` | `ModernParameterHeaders`: `x-mcp-header` validation on `tools/list`, `Mcp-Param-*` mirroring on `tools/call` (2026-07-28) |
| `skill-mcp-manager/header-mismatch-retry.ts` | HeaderMismatch (-32020): one re-list and one resend under a new id |
| `skill-mcp-manager/cleanup.ts` | `disconnectSession()`, `disconnectAll()`, `forceReconnect()`, idle timeout (5 min), SIGTERM/SIGINT handlers |
| `mcp-oauth/provider.ts` | `McpOAuthProvider`: login (PKCE S256 check, client selection, scope selection, redirect), refresh under the token-file lock, token storage |
| `mcp-oauth/oauth-authorization-flow.ts` | PKCE verifier/challenge, browser open, 5-min timeout |
| `mcp-oauth/discovery.ts` | `discoverOAuthServerMetadata()`: protected resource metadata (challenge URL, path-inserted, root), resource selection, cache |
| `mcp-oauth/authorization-server-metadata.ts` | Authorization server metadata: RFC 8414 then OIDC candidates, exact issuer check |
| `mcp-oauth/oauth-url.ts` | `parseOAuthUrl()`: https, or http on loopback hosts only |
| `mcp-oauth/scope.ts` | `selectAuthorizationScopes()`: step-up, challenge, configured, `scopes_supported`, `offline_access` |
| `mcp-oauth/token-exchange.ts` | Token requests (bounded at 15 s), `McpOAuthTokenError`, token data |
| `mcp-oauth/refresh-lock.ts` | `withTokenFileLock()`: cross-process lock around read-refresh-write |
| `mcp-oauth/dcr.ts` | `getOrRegisterClient()`: configured client id, then Client ID Metadata Document, then stored or new dynamic registration |
| `mcp-oauth/step-up.ts` | `isStepUpRequired()`, `mergeScopes()`, `parseWwwAuthenticate()`: 403 scope escalation |
| `mcp-oauth/refresh-mutex.ts` | Per-server refresh mutex: one in-flight refresh, all waiters share the result |
| `mcp-oauth/resource-indicator.ts` | `selectResourceIndicator()`: the protected resource document's `resource` when it covers the server URL, else `getResourceIndicator()` |
| `mcp-oauth/schema.ts` | Zod `McpOauthSchema` (`clientId`, `scopes`) |
| `mcp-oauth/storage-index.ts` | `index.json` server-URL → token-file index; atomic rename + chmod writes |
| `mcp-oauth/callback-server.ts` | `findAvailablePort()`, `startCallbackServer()` for local OAuth callback |
| `mcp-oauth/storage.ts` | `loadToken()` / `saveToken()`, keyed by server URL |

## NOTES

- **Per-session isolation:** client keys start with `${sessionID}:${skillName}:${serverName}`, followed by the skill's provenance and the policy identity when present. The same skill in two sessions does not share state.
- **Transports:** stdio (local process via `StdioClientTransport`) and HTTP (remote via `StreamableHTTPClientTransport`; an explicit `type: "sse"` uses the legacy HTTP+SSE `SSEClientTransport`, #9050). Connection type inferred from `url` vs `command`, or explicit `type` field.
- **OAuth flow:** authorization follows the server's responses, never error text: the OAuth fetch sets `Authorization` per request, refreshes on 401 and signs in with the `WWW-Authenticate` challenge, and steps up on 403 `insufficient_scope`. Login refuses authorization servers without PKCE S256. Refresh is coalesced in-process (`withRefreshMutex`) and across processes (token-file lock).
- **Env hygiene is a security boundary:** stdio servers never inherit npm/pnpm/yarn config vars or secret-bearing env vars (`env-cleaner.ts`); only values the skill's own `env` block declares pass through. Errors leaving the manager are token-redacted (`error-redaction.ts`). Preserve both when touching client construction or error paths.
- **Cleanup:** idle clients evicted after 5 minutes. Process signal handlers close all transports on SIGINT/SIGTERM. `disconnectAll()` is safe across plugin reloads.
