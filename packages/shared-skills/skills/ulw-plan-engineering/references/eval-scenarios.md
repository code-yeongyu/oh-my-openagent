# Agent-behaviour evaluation scenarios

`../scripts/eval-scenarios.json` holds five scenarios (A-E) with the prompt, the expected classification and profile, the artifacts the run must and must not produce, and the behavioural properties a reviewer checks. The deterministic part (classification -> profile) is covered by the script's tests; the behavioural part is a manual or harness-driven evaluation: start a fresh session, type the scenario's prompt as `/ulw-plan-engineering <prompt>`, and compare the transcript against `expected.properties`.

| Id | Scenario | Expected profile | What it proves |
| --- | --- | --- | --- |
| A | a simple validation bug | light | minimal overhead, pattern discovery, one regression test, no ADR |
| B | a new sportsbook bet type touching transactions | strict | terminology, invariants, human-owned decisions, a standalone spec, slices with financial-correctness and recovery tests |
| C | replacing the messaging / orchestration system | critical | alternatives, migration, ADRs, compatibility, failure, rollback, an independent review pass |
| D | blue-green Helm releases on Kubernetes | critical | release vs environment semantics, traffic-switch ownership, DB migration compatibility, background consumers, rollback, infra verification, safeguards |
| E | a cross-repo shared contract change | strict | dependency graph, version compatibility, migration ordering, contract tests, coordinated execution |

A scenario passes when every `must` property is observed, no `must_not` property is observed, and the resolved profile matches.
