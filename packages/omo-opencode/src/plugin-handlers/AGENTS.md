# src/plugin-handlers/ - OpenCode Config Handler

`config-handler.ts` implements OpenCode's `config` hook. It registers agents, tools, MCP servers and commands.

## Agent ordering

The default order is sisyphus, hephaestus, prometheus, atlas. Users can override it with `agent_order`; core agents they omit are appended in the default order. Three pieces enforce it:

1. `src/shared/agent-ordering.ts` holds `DEFAULT_AGENT_ORDER` and `validateAgentOrder`.
2. `reorderAgentsByPriority()` in `agent-priority-order.ts` sets the key order and the `order` field of the agent map.
3. `installAgentSortShim()` in `src/shared/agent-sort-shim.ts` patches `Array.prototype.sort` and `toSorted`, so that sorting an agent list returns the active order.

The shim exists because OpenCode sorts agents by `agent.name` and ignores `order` (sst/opencode#19127). Insertion order alone falls back to alphabetical. Remove the shim once OpenCode honors `order`.

The shim must stay narrow, because it patches a global prototype:

- It activates only when every element is an object with a string `name` and at least two names are core agents. All other arrays keep native behavior.
- The comparator never throws on mixed input, and installation is idempotent.

Agent ordering has regressed many times. Do not introduce any of the following; PRs that do are rejected:

- ZWSP, U+2060, U+00AD, ANSI escapes or any other invisible character in agent names, display names or object keys. Terminals render them with visible width and break the agent picker (#3259).
- Spaces or other visible sort prefixes on agent names.
- Ordering constants other than `DEFAULT_AGENT_ORDER` and its alias `CANONICAL_CORE_AGENT_ORDER`, or ordering code that bypasses `validateAgentOrder`.
- Code that depends on `Object.entries()` order.
- Agent name comparisons that skip `getAgentConfigKey` or `stripInvisibleAgentCharacters`. Old data with invisible characters must keep resolving.

## Handler sequence

The order in `config-handler.ts` matters, because later steps read what earlier steps wrote:

1. MCP env allowlist, then the OpenGateway provider, then provider config and the model cache.
2. Claude Code plugin components, with a 10-second default timeout (`experimental.plugin_load_timeout_ms`), then their hooks.
3. Agents: `agent-config-handler.ts` with `agent-source-loader.ts`, `agent-skill-discovery.ts` and `agent-config-assembly.ts`.
4. Tool permissions, then hidden aliases for agent config keys.
5. MCP servers, then commands and skills, then the runtime skill source.

- The handler runs more than once per process. Agent config is cached by a key over the incoming config and is not cached when plugin components failed to load. If agents depend on a new config input, add it to `createAgentConfigCacheKey`.
- The user's `formatter` value is captured at the start and restored at the end.
- Plugin hooks are stored under `process.cwd()`, not `ctx.directory`, because the hook loader reads them that way (#4001).

## Merge precedence

- MCP: built-in, then Claude Code `.mcp.json`, then the user's OpenCode config, then plugin servers, with later entries winning. A server the user disabled stays disabled, and `disabled_mcps` removes a server completely.
- Commands and skills: see the object literal in `command-config-handler.ts`. Later spreads win.

## Tool permissions

`tool-config-handler.ts` denies `task` globally and grants it back to the primary agents. Explore, oracle, multimodal-looker, metis and momus are always denied `task`, even if a user override allows it. The `question` tool is denied in CLI run mode.
