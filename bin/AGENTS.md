# bin/ - Published Launcher Shim

Plain Node entry point for every public CLI alias. It picks an installed platform package and spawns that package's generated `bin/oh-my-opencode.js`. The TypeScript CLI itself lives in `packages/omo-opencode/src/cli/`.

| File | Role |
|------|------|
| `oh-my-opencode.js` | Entry for all aliases |
| `platform.js`, `platform.d.ts` | OS, arch and libc to an ordered package list, including x64 `-baseline` candidates |
| `version-mismatch.js` | Detects a platform package whose version differs from the wrapper's; `postinstall.mjs` reports it |

## Runtime flow

1. Derive the invocation name. For `lazycodex` and `lazycodex-ai`, `update` and `uninstall` run the Node installer `packages/omo-codex/scripts/install-local.mjs` directly.
2. Resolve the ordered platform package candidates (`oh-my-opencode-*`, or `oh-my-openagent-*` for the lazycodex wrappers) and spawn the first installed one. A spawn error or `SIGILL` moves on to the next candidate.
3. The generated launcher runs root `dist/cli` with Bun. If Bun is missing or dies with `SIGILL`, it runs `dist/cli-node` with Node, so a `SIGILL` is normally handled there and not by switching to a baseline package.

## Rules

- Keep this directory Node-compatible, and do not import from `packages/omo-opencode/src/`: the shim must work from the published package layout.
- Keep all five aliases: `oh-my-opencode`, `oh-my-openagent`, `omo-agent-toolkit`, `lazycodex`, `lazycodex-ai`. This package must not claim `omo`, which belongs to `omo-ai`; `script/bin-map.test.ts` enforces both.
- Do not hard-code one package family. `postinstall.mjs` and the publish-time rewrites share this alias-to-family mapping.
- Do not remove the baseline fallback without updating the platform tests and the publish-platform coverage.
- Do not edit the launchers under `packages/oh-my-opencode-*/bin/`; regenerate them with `script/build-binaries.ts`.
- When no package resolves, the error must name the detected platform and the ordered candidates.

Test with `bun test bin`.
