# coding-agent-sessions: Cross-Agent Session Finder (TypeScript SDK)

## OVERVIEW

A strict TypeScript SDK on Bun that finds, lists, searches and reads local coding-agent sessions across 28 sources (Codex, Claude, OpenCode, OMO/Senpi/pi, agy, omo-harness threads from the fap-drivers skill and a long tail), normalized into one `Session` row. One surface definition serves the SDK (`scripts/sdk.ts`), the CLI and the MCP server (`scripts/cli.ts`). It replaced the Python finder (#15608) with the same scanning behaviour and output; `scripts/tests/goldens/` holds that finder's captured output and the parity test replays it.

## STRUCTURE

```
coding-agent-sessions/
├── SKILL.md                   # teaches the SDK; cheap (one source) calls first
├── references/                # store layouts per source (codex, claude, senpi, opencode, agy, omo-harness, all-platforms)
├── agents/openai.yaml
└── scripts/
    ├── sdk.ts                 # connect(runtime?) -> { sources, sessions, transcript, session(id) }
    ├── surface.ts             # the ops, defined once (vendored skill-creator surface library)
    ├── cli.ts                 # runCli: `bun cli.ts sessions list ...`, `bun cli.ts mcp`
    ├── vendor/surface/        # byte-identical copy (see SOURCE.json); never edit
    ├── src/
    │   ├── ops.ts             # input checks -> scan -> payloads; refusals are { kind: "error" } results
    │   ├── finder.ts rows.ts  # list/search/get payloads, row JSON, match reasons (Python string semantics)
    │   ├── scanners.ts        # source registry, aliases, scan + dedupe
    │   ├── transcript-read.ts # bounded head/tail slices with byte offsets
    │   ├── runtime.ts         # injected env, `opencode` exec, clock, workers
    │   ├── fsx.ts sqlite.ts json.ts time.ts transcript*.ts types.ts results.ts
    │   └── sources/           # one scanner per store family
    └── tests/                 # parity (22 goldens), per-source, ops; not shipped
```

## CONVENTIONS

- Behaviour matches the Python finder: same roots, globs, newest-2,000-files cap, field precedence (`||` where Python had `or`), timestamp strings (`time.ts` reproduces `datetime.isoformat()`), ordering by the `created_at` string, dedupe rule. Change behaviour only on purpose, with a golden or test that shows it.
- Strict TS: `scripts/tsconfig.json` (strict, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`); no `any`, no `as` casts beyond `as const`, no `!`; every catch narrows or rethrows; files at most 250 pure LOC.
- Sources read only. SQLite stores open read-only with `query_only`; a WAL store without its `-shm` is copied to a temp dir first, because any open would create the `-shm` next to it.
- Nothing persistent is written: no cache, no index. The skill tree ships inside a signed app bundle (#11373); `bundled-skill-scripts-write-nothing.test.ts` runs the CLI on a shipped copy and fails on any changed file.
- Fixtures are synthetic. Never copy real session content into a test or golden.

## ANTI-PATTERNS

- Answering from previews alone: read a `transcript.read` slice or the raw `path`.
- Usage-only stores as sources (Copilot OTEL, Mux, tokscale caches).
- A Claude subagent's embedded `sessionId` as its identity: use `agentId` plus the parent folder.
- A source without a bounded root probe: register it in `scanners.ts` with fixed roots plus `root`.

## COMMANDS

```bash
# from the repository root
bun check --no-script --all -p packages/shared-skills/skills/coding-agent-sessions/scripts/tsconfig.json
bun test packages/shared-skills/skills/coding-agent-sessions/scripts/tests
# from scripts/
bun cli.ts sessions list --source senpi --since 7d --limit 10
```

- Parent (source checkout only): `packages/shared-skills/AGENTS.md`.
