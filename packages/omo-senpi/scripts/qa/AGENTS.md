# scripts/qa

Drivers that test the built plugin against the real `senpi` binary. Unit tests check wiring; these record what happens in a session. Most drivers document their scenarios, flags and exit codes in the file header, so read that first. This file covers how to choose a driver and the rules they share.

## Lanes

| Lane | Drivers |
|------|---------|
| Harness check | `drive.mjs`; run `--self-test` first. |
| Task | `task-e2e.mjs`, `task-load-skills-e2e.mjs`, `task-depth-e2e.mjs`, `task-runtime-fallback-e2e.mjs`, `task-openai-lane-e2e.mjs`, `task-terminal-provider-error-qa.mjs`, `isolation-e2e.mjs` (isolated checkout and merge-back), `task-13.test.ts` (engine wiring) |
| Team | `team-e2e.mjs`, `team-resume-e2e.mjs`, `team-e2e-crash.mjs`, `team-delete-6413-qa.mjs` |
| RPC and resume | `task-rpc-e2e.mjs`, `task-resume-e2e.mjs`, `task-resume-failure-e2e.mjs`, `task-parent-restart-e2e.mjs` |
| Daemon host | `task-host-e2e.mjs`, `task-host-e2e-shards.mjs` (faults), `task-host-e2e-shard-cost.mjs` (cost) |
| Workflow | `dag-*.ts`, `dag-owner-scope.mjs`, `session-dag-resume-qa.mjs`, `mass-ulw-prompts-e2e.mjs` |
| Continuation | `policy-continuation-e2e.mjs`, `probe-continuation.mjs`, `probe-cross-session.mjs` |
| Memory | `memory-e2e.mjs`, `memory-model-fallback-e2e.mjs`, `memory-skill-startup-e2e.mjs`, `reflection-recap-e2e.mjs`, `memory-write-visual-qa.mjs`, `recall-*-bench.mjs` |
| Kibitzer | `kibitzer-*.mjs`; see [Kibitzer packaging lane](#kibitzer-packaging-lane). |
| Computer use | `computer-eval-e2e.mjs` (eval binding, both kernels, real compaction), `computer-use-e2e.mjs`, `computer-control-rpc-e2e.mjs`, `computer-control-live-macos.mjs`, `cu-eval/` |
| Prompts and input | `ultrawork-receiver-e2e.mjs`, `ulw-prompts-e2e.mjs`, `skill-pointers-e2e.mjs`, `todo-fanout-reminder-e2e.mjs`, `fallback-architect-e2e.mjs`, `git-master-attribution-e2e.mjs` |
| Agents and models | `curated-agents-e2e.mjs`, `plan-gated-agents-e2e.mjs`, `model-profile-e2e.mjs`, `variant-thinking-e2e.mjs`, `parallelism-eval-e2e.mjs` |
| Runtimes and SDKs | `lsp-e2e.mjs`, `ast-grep-mcp-e2e.mjs`, `agent-toolkit-eval-sdk-qa.mjs`, `bunshin-ts-eval-sdk-qa.mjs`, `kernel-tools-python-e2e.mjs` |
| Other components | `claim-receipt-e2e.mjs`, `claim-receipt-replay.mjs`, `desktop-toolkit-rpc-e2e.mjs`, `onboarding-e2e.mjs`, `telemetry-*-e2e.mjs`, `x-search-live-e2e.mjs` |
| Thread | `thread-tools/run-all.mjs`; see [Thread suites](#thread-suites). |
| Resilience | `task-14/run-all.mjs`: fault injection against a real socket host. |
| Equivalence goldens | `fused-equivalence-e2e.mjs` compares against `fused-equivalence-golden/`. CI runs it. |
| Supply chain | `dependency-diff-check.mjs --base <rev> --head <rev>` fails when any manifest or lockfile gains a dependency. |

`*-mock-provider.ts` files belong to the driver they are named after. Do not share one between lanes.

## Rules

- Never run QA against the real `~/.senpi/agent` or `~/.omo`. Sandbox isolation and its proof are mandatory.
- Never treat output text or a living process alone as proof of a spawn or revival. Require structured events, a PID plus the child session JSONL, mailbox state, or exact transcript markers.
- Never accept an in-process fallback as proof of process execution. Require process mode with a PID and child session JSONL, or a named spawn failure.
- Never wait without a bound. Wait on an event, a file change or a process exit with a deadline, never on a fixed sleep.
- Clean up on success, failure and interrupt: leave no orphaned process, and stop only processes this run started.
- A missing `senpi` binary, or a skipped scenario, is never a pass.
- The final output is machine-readable JSON with PASS or FAIL per check.
- Pass every child environment through `withTelemetryOptOut` (`telemetry-opt-out-env.mjs`) or `isolatedChildEnv`, so QA traffic never reaches production analytics. A test fails on a driver that starts the runtime without it.
- Report `isolationCertified` for controlled roots separately from `realHomeIsolationCertified`, `realSenpiUntouched`, `realOmoUntouched` and the changed-path lists. Empty lists or equal digests cannot certify a truncated observation.
- Secret-bearing files are compared by mode and size only. Never read their contents (#15311).
- Keep `TOKEN`, `SECRET`, `PASSWORD`, `COOKIE`, `CREDENTIAL` and `API_KEY` variables out of environment snapshots.
- In ultrawork QA, `update_plan`, `multi_agent` and `spawn_agent` are forbidden markers, and the directive must be a hidden message, never user transcript text.
- Start `computer-control-live-macos.mjs` from Terminal or the app that holds the Accessibility permission, never from a disclaimed spawn.
- A child provider must never consume the parent's scripted sequence. Do not leak parent or child selectors into the other's text.
- An interactive session also requests a title from the provider in the background. Answer that request on its own lane, or it consumes a step of the parent's script.
- Seed memory through an RPC session. A `-p` run writes to `transient-runs/`, so the session under test never sees what it stored.

## Shared helpers

- `drive.mjs`: `createSandbox`, `seedSandbox`, `cleanupSandbox`. It ignores a caller-provided agent directory.
- `isolation-state.mjs`: snapshots and the isolation verdict. `task-e2e-analysis.mjs`: event parsing and change classification.
- `resume-e2e-runtime.mjs`: `pollUntil`, task-record readers and process-group cleanup.
- `mock-provider/index.ts`: the scripted in-session provider, loaded with `senpi -e`.
- `mock-completions-server.mjs`: the HTTP mock. An in-process child must always leave through a real HTTP client, because Senpi rebuilds a child request from the provider config. It serves one step per request from a single global cursor, so a `steps(body)` function must place its step at that index.

## Daemon-host drivers

These need a compiled `omo` binary.

- Point all three of `OMO_CODING_AGENT_DIR`, `SENPI_CODING_AGENT_DIR` and `PI_CODING_AGENT_DIR` at the sandbox; the binary reads `OMO_` first.
- Sandbox `HOME` before the first call, because the runtime is provisioned under `$HOME/.omo/binary-runtime/`.
- Use `createRunRoot` from `task-host-e2e-sandbox.mjs`. Its short path keeps the socket inside the platform's path limit.
- The daemon loads extensions only from its launch spec, so copy the mock provider into the sandbox's provisioned plugin.

`task-host-e2e-shards.mjs --bin <omo> --older-bin <omo> --before-bin <omo> --out <dir> [--control] [--only <groups>] [--keep-sandbox]`:

- `--older-bin` must carry the same version of omo as `--bin` with a lower engine ordinal, because the runtime directory and launch profile are keyed by version. `--before-bin` is the build from before sharding.
- `--only` takes the groups in `task-host-e2e-shards-eval.mjs`. The `contracts` gate can fail a run but never replaces a live row.
- `--control` must reproduce the shared-host cascade on the `--before-bin` build.

`task-host-e2e-shard-cost.mjs --bin <omo> --before-bin <omo> --out <dir> [--samples 20] [--target id=value] [--skip <section>] [--control] [--keep-sandbox]`:

- Exit 0 means all targets passed, 2 a measured target failure, 1 incomplete evidence or failed cleanup. `--reevaluate <shard-cost.json>` judges saved results again.
- Keep at least 20 samples per latency scenario.
- When checking an idle host, test process liveness, not socket connectivity: a connection restarts the idle window.

## Kibitzer packaging lane

Run these in order against the built bundle. Each later step proves that it judged the same bytes as the manifest.

```bash
qa() { script="$1"; shift; env -u OMO_PACKAGE_DIR -u SENPI_PACKAGE_DIR -u PI_PACKAGE_DIR bun "packages/omo-senpi/scripts/qa/$script" "$@"; }
qa package-dir-hygiene-probe.mjs --mode clean --evidence-dir <d>/package-dir
qa kibitzer-sidecar-manifest-check.mjs --evidence-dir <d>
qa kibitzer-sidecar-package-probe.mjs --manifest <d>/manifest.json --evidence-dir <d>/package-probe
qa kibitzer-sidecar-recovery-probe.mjs --manifest <d>/manifest.json --command-file <d>/package-probe/omo-command.txt --evidence-dir <d>/recovery
qa kibitzer-sidecar-e2e.mjs --scenario all --evidence-dir <d>
qa kibitzer-sidecar-tui-qa.mjs --command-file <d>/package-probe/omo-command.txt --evidence-dir <d>/tui   # needs Chrome
```

A leaked `*_PACKAGE_DIR` makes Senpi load assets from another tree, so the hygiene probe must pass first. Its control, `--mode contaminated --set SENPI_PACKAGE_DIR=/tmp/x`, must exit 1. Exit 2 means the probe itself is broken, so its clean result proves nothing.

## Thread suites

- `gateway` drives real terminals and hosts on a released engine. `THREAD_QA_SENPI_VERSION` is required.
- `legacy` drives the components from source and needs `THREAD_QA_SENPI_ROOT` and `THREAD_QA_DESKTOP_ROOT`; without them its scenarios report `SKIP`.
- Scenarios run one at a time, because each owns its ports, sockets and terminals.
- Import modules from another checkout with a dynamic `import()` of a path read from the environment, never with a hard-coded path.
- Set `THREAD_QA_SENPI_ROOT` and `THREAD_QA_EVIDENCE_ROOT` for `task-14/`. Its built-in defaults fit one developer's machine only.

## Commands

From the repository root:

```bash
node packages/omo-senpi/scripts/qa/drive.mjs --self-test
SENPI_BIN="$(command -v senpi)" node packages/omo-senpi/scripts/qa/task-e2e.mjs
BUN_BIN="$(command -v bun)" node packages/omo-senpi/scripts/qa/policy-continuation-e2e.mjs   # needs the staged agent toolkit
THREAD_QA_SENPI_VERSION=<engine> bun packages/omo-senpi/scripts/qa/thread-tools/run-all.mjs --suite gateway
bun run build:senpi-plugin   # first, for every lane that uses the built plugin or staged runtimes
bun run test:senpi           # package gate
```

Evidence goes under `.omo/evidence/omo-senpi-adapter/<slug>/`, resolved with the `senpi-qa` skill's script; see the package and root AGENTS.md.
