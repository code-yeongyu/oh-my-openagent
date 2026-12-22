# src/features/skill-mcp-manager/ - Skill MCP Client Re-exports

Every non-test file here re-exports `packages/mcp-client-core/src/skill-mcp-manager/`. Change behavior there. [`packages/mcp-client-core/AGENTS.md`](../../../../mcp-client-core/AGENTS.md) documents connections, transports, OAuth and retries.

This is the third MCP tier: servers declared in a skill's frontmatter or `mcp.json`, called through the `skill_mcp` tool.

## OpenCode wiring

| Where | What |
|-------|------|
| `src/create-managers.ts` | Creates one `SkillMcpManager` for the plugin |
| `src/plugin/event-session-lifecycle.ts` | Calls `disconnectSession()` on `session.deleted` |
| `src/plugin-dispose.ts` | Calls `disconnectAll()`. The manager stays usable afterwards, because sessions can outlive a plugin reload. |
| `src/plugin/command-execute-before.ts` | `/omo-mcp-env-grant` calls `grantEnvironment()` |

## Invariants

- Clients connect on first use and belong to one session, skill, server and skill origin. Never share a client across sessions.
- Inherited environment variables that look like secrets, and npm, pnpm and yarn config, are removed before a stdio server starts. Variables the skill declares in `env` are passed through on purpose.
- Environment access for project skills needs a grant from the user. Do not bypass the grant policy.
- Errors are redacted before they are logged.
- OAuth providers are keyed by server URL, and tokens never cross servers.
