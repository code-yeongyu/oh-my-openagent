# onboarding components

This directory registers two components: `onboarding` (`component.ts`, the first-run tour in a session) and `onboarding-scan` (`scan-component.ts`, the scan, apply and understanding RPCs the desktop uses). Both share one install-wide state and one scan implementation.

## Files

| Path | Purpose |
|------|---------|
| `state.ts`, `state-rpc.ts`, `claim-owner.ts` | Claim and completion markers, `omo.onboarding.state.*`, and the claim-owner check. |
| `scan-contract.ts`, `scan-component.ts`, `scan-runtime.ts` | `omo.onboarding.scan` and `omo.onboarding.apply`. |
| `understand-*.ts` | `omo.onboarding.understand`, `.skip` and `.stop`; contract in `understand-contract.ts`. |
| `session-history/`, `session-history-rpc.ts` | Read-only transcript discovery, `omo.onboarding.projects` and `omo.onboarding.sessions`. |
| `tui-memory-tools.ts`, `session-history-tool.ts` | Definitions of the three onboarding tools; their bodies are in the `*-runtime.ts` files. |

Two sidecars keep this out of the entry bundle: `extensions/omo-onboarding-scan.js` (`scan-runtime-loader.ts`) and `extensions/omo-session-history.js` (`session-history-runtime-loader.ts`). Method and tool names register synchronously and delegate. A load failure answers with a fixed sentence and never with the import error, which names local paths (#15352).

## Claim and completion

- The claim is taken on the first real interactive prompt, not on `session_start`. `--onboard` starts immediately in the TUI and consumes its process latch at claim. A preview neither claims nor starts the history read.
- `onboarding-completed` is the claim marker, despite its name. `onboarding-completion` records a finished onboarding. A claim marker without `claimedAt` comes from an older engine and still means completed.
- Releasing a claim never erases a recorded completion. `reset` clears both markers and this process's pending run.
- A claim whose owner is gone (dead or reused pid) is taken over. A claim without an owner is abandoned after 24 hours. An owner that cannot be checked keeps its claim.
- When the engine reads context files from the agent directory only (`agentDirOnly`), the `onboarding` component registers nothing. Such an engine runs for a separate identity and must not see the owner's past sessions (#15455).

## Consent and privacy

- No scan calls a model or opens a socket. A scan's session digests stay in memory with the retained scan. The `onboarding_session_history` tool is the exception: it writes its digests under the engine state directory.
- `understand` needs `consent: true`, because it sends digests and each project's `AGENTS.md` to the model provider. It returns candidates and writes nothing.
- `onboarding_memory_apply` writes only the candidates the user selected, through the memory component's facts applier.
- The tour never starts a scan from `register()`, only after a claim succeeds.
- The first onboarding turn never waits for session history. That summary arrives on the next turn.

## Scan and apply

- Retained scans and the last captured credential store belong to the engine process, not to a session: the desktop scans on one control session and applies on another. At most eight scans are kept, for ten minutes each.
- A scan can be applied once. Mark it applied synchronously, before any await, so that two racing applies cannot both run. It stays retained for the understanding step.
- Apply re-reads every requested stage's targets and compares them with what the scan read. Anything that changed answers `stale` and is not written.
- Write credentials only through the engine's own `authStorage`, under its lock, so that a token refresh during the apply is merged. With no store the apply refuses instead of writing `auth.json` unlocked.
- Custom providers are included in an RPC scan only when requested.

## Interrupted facts applies

The envelope in `<facts>/applied/<batchId>/` is kept when an apply throws or its lock stays busy. `components/memory/facts-applied-reconcile.ts` finishes it later, or a retry with the same client `batchId` (a UUID v4) does. A committed batch is answered from its receipt and never written twice.
