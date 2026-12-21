# omo-senpi src

Source root of the Senpi adapter package. The package barrel (`index.ts`) exports only `omoSenpiAdapterPackageName` and re-exports `./install`; everything else is consumed through `extension/index.ts` (extension entry) and per-component barrels. Package anatomy, build, and QA live one level up in `../AGENTS.md`.

## WHERE TO LOOK

| Task | Location | Notes |
|------|----------|-------|
| Extension entry / composition | `extension/` | `index.ts` (source entry, eager task), `bundled-index.ts` (built entry, lazy task runtime). Own AGENTS.md. |
| Install / uninstall | `install/` | `runSenpiInstaller` / `runSenpiUninstaller`, local launcher, atomic settings writes. |
| Real host modules for tests | `senpi-test-runtime.ts` | Resolves the installed `@code-yeongyu/senpi` dist and imports real theme/ModelRegistry/ModelRuntime at load time. |
| Deep components | `components/{task,memory,lsp,telemetry,init-deep-advisor}/` | Each has its own AGENTS.md; `memory/` additionally documents `worker/`, `commands/`, `palace/`. |
| Bundled remote MCPs | `components/builtin-mcps/` | `context7` + `grep_app` HTTP declarations, `CONTEXT7_API_KEY` bearer gating, and the disable switches. Own AGENTS.md. |
| X search | `components/x-search/` | Credential-gated `x_search` tool and conditional skill (files, gating, contract, error codes, backtest pointer). Own AGENTS.md. |
| Small components | `components/*` | Single-purpose factories (ulw-loop, config-watch, onboarding, fallback-architect, ...) documented in `../AGENTS.md`. |

## Root audit gates

Colocated at `src/` root. These are executable package-contract tests, not documentation:

- `bundle-purity.test.ts` - import allowlist for the extension bundle; keep aligned with `SENPI_LOADER_ALIASES` in `plugin/scripts/build-extension.mjs` (peer-external rule in `../AGENTS.md`).
- `bundle-size.test.ts` - raw byte budget for built `plugin/extensions/omo.js`. A ceiling increase is measured, never estimated: a single PR raises it in its own measured change with sizes before/after and the reason; a bundle-train batch sets it to the batch's measured `omo.js` size (plus the standing headroom) in its own integration commit, with the measurement in the batch PR body.
- `package-shape.test.ts` - adapter manifest contract; license/notice files must ship with generated artifacts.
- `plugin-manifest.test.ts` - packaged plugin manifest.
- `runtime-dependency-resolution.test.ts` - a symlinked plugin without host hoisting still resolves runtime deps from the real path.
- `runtime-package.test.ts` - LSP daemon runtime staging: manifest pins sorted outputs; tampered output rejected.
- `extension-node-runtime-audit.test.ts` - scans extension sources for Bun-only `import.meta.dir` / `import.meta.file` to keep the bundle loadable under plain Node/jiti (v5.0.0-beta.1 regression).
- `omo-native-capture-path.audit.test.ts` - checks that native telemetry reaches the transport only through the validated forwarding path.
- `omo-sdk-reachability.audit.test.ts` - checks which modules import the OmO SDK or read `OMO_SDK_ROOT`.
- `skills-sync.test.ts` - synced skills carry no foreign harness tokens (`codex`, `multi_agent`, `spawn_agent`, case-insensitive).
- `windows-console-hide.test.ts` - every production `node:child_process` call in the package passes `windowsHide: true`, so no spawn opens a console window that steals the user's focus on win32. It resolves the entry points each file imports (the whole `spawn`/`exec`/`fork` family, aliases included) and walks the source tree, because the hand-listed `spawn(`-only predecessor missed the `execFile` probes behind #8501. A foreground process that must keep the user's console opts out with a `windowsHide-exempt:` comment stating why, at the call site.

## CONVENTIONS

- Tests colocated (`*.test.ts`), Bun runner, `#given ... #when ... #then` names; `FakeExtensionAPI` drives registration without a host.
- Components are factory objects (`create*Component()`) with `register(pi, ctx)`; registration order lives in `extension/component-list.ts`.
- Host surface is consumed only through `extension/types.ts` structural ports (`SenpiExtensionAPI`, `ComponentContext`), never concrete senpi types outside `extension/`.

## COMMANDS

```bash
bun test packages/omo-senpi                                   # package suite
bun check --no-script --all -p packages/omo-senpi/tsconfig.json   # typecheck
bun run test:senpi                                            # full gate: build + stage + typecheck + tests
```

## ANTI-PATTERNS

- Don't loosen an audit gate to unblock a build; fix the violation or deliberately change the contract.
- Don't add runtime dependencies without keeping `runtime-dependency-resolution.test.ts` / `runtime-package.test.ts` green from a symlinked install.
- Don't grow the package barrel; new surface goes through `extension/` or a component barrel.
