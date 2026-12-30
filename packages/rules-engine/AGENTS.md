# rules-engine - Rule Discovery and Matching (Core)

Finds markdown rule files, matches them against a target path, and finds `AGENTS.md` files above a directory. It holds two separate APIs, both in production:

| API | Consumers | Main files |
|-----|-----------|------------|
| Root `src/`: simple functions | The OpenCode `rules-injector` and AGENTS.md injector hooks, `agents-md-core` | `finder.ts` (`findRuleFiles`), `matcher.ts` (`shouldApplyRule`), `agents-md.ts` (`findAgentsMdUp`) |
| `src/engine/`: a stateful engine with session state, formatting and character budgets | The Codex `rules` component | `engine.ts` (`createEngine`), `finder.ts`, `matcher.ts`, `formatter.ts`, `truncator.ts` |

A change to rule sources, markers or matching usually has to be made in both trees.

## Sources

| Source | Root API | Engine |
|--------|----------|--------|
| Project `.omo/rules`, `.claude/rules`, `.cursor/rules`, `.github/instructions`, `.github/copilot-instructions.md` | yes | yes |
| Home `~/.omo/rules`, `~/.opencode/rules`, `~/.claude/rules` | yes | yes |
| `.sisyphus/rules` (project and home; deprecated, logs a warning) | yes | no |
| Project `CONTEXT.md`, plugin `bundled-rules/` | no | yes |

- Project directories are collected while walking up from the target toward the project root. Rule files end in `.md` or `.mdc`.
- Order: project rules before home rules, then the nearest to the target first, then `SOURCE_PRIORITY` (lower first).
- Frontmatter globs (`globs`, `paths`, `applyTo`) are matched with picomatch against the relative path and the basename; `!` globs exclude. `alwaysApply: true` skips matching.

## Rules

- Default character budgets per rule and in total: static 12000/40000, prompt-time 6000/16000, dynamic 4000/10000, post-compact 3500/4000 (`src/engine/constants.ts`).
- `src/engine/` uses `.js` import suffixes and root `src/` uses none. Do not normalize either tree.
- Runtime dependencies are `picomatch` and `@oh-my-opencode/utils` only.
- `AGENTS.md` discovery lives here; its injection lives in [`agents-md-core`](../agents-md-core/AGENTS.md).
