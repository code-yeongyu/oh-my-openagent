# Performance Audit Baseline (2026-12-20)

## Scope
This baseline covers member cold/revive startup, repository-wide TypeScript checks, and TLA-ts lifecycle models using synthetic process fixtures.

## Measurements

| Workload | Result |
| --- | --- |
| `bun script/qa/member-boot-profile.ts` | `senpi_loaded` **860 ms**; first child bootstrap **512 ms**; first session start **1,350 ms**; peak RSS **320,632 KB** |
| Largest measured module imports | `senpi-codemode` **411 ms**; `member-extension` **275 ms** |
| `bun run typecheck` | wall **12.56 s**; peak RSS **1,084,960 KB**; pass |
| TLA-ts all models | **15/15 pass**, drift **0** |

## Observed hot path
The first member boot is dominated by process/module startup and extension loading. The profile also shows repeated child startup on revive. This should be optimized only after a focused regression harness is in place, because lifecycle isolation and reattachment correctness are safety-critical.

## Ideal state
- Cold start and revive remain lifecycle-correct while avoiding unnecessary repeated module initialization.
- TUI/agent-loop responsiveness is preserved under member churn.
- Startup latency and peak RSS have explicit baselines and regression thresholds.
- TLA-ts lifecycle models remain passing with zero drift.

## Next proof step
Build a synthetic startup benchmark matrix (cold, warm, revive, concurrent members), then optimize one measured phase at a time with focused tests and runtime captures.
