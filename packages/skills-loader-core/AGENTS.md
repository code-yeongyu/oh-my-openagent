# skills-loader-core - Skill Loading and Matching (Core)

Skill discovery, built-in skills and skill matching for the OpenCode edition. `omo-opencode` reaches it through re-exports in `src/features/builtin-skills/`, `src/features/opencode-skill-loader/`, `src/features/opencode-runtime-skills/`, `src/tools/skill/` and `src/hooks/auto-slash-command/`.

| Area in `src/` | Purpose |
|----------------|---------|
| [`features/opencode-skill-loader/`](src/features/opencode-skill-loader/AGENTS.md) | Discovery, parsing, containment checks, merging |
| [`features/builtin-skills/`](src/features/builtin-skills/AGENTS.md) | Built-in skill catalog |
| `features/opencode-runtime-skills/` | Serves the security skills to OpenCode from a loopback HTTP server |
| `tools/skill/` | Matching a requested name to a skill or command |
| `hooks/auto-slash-command/` | Slash command detection and the processed-command store |
| `shared/`, `config/` | Project and config directory discovery, shell env, skills config schema |

## Notes

- `matchSkillByName()` tries the exact name, then a retired-name alias, then the last segment of a namespaced name. An ambiguous short name resolves to nothing.
- The runtime skill server must stay on loopback with `cache-control: no-store`. It uses `Bun.serve` under Bun and `node:http` otherwise.
- `src/hot-import-graph.test.ts` guards the startup import graph. Load heavy modules lazily, as `config/lazy-zod.ts` does.
