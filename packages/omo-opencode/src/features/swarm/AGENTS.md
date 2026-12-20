# src/features/swarm/ -- Capy Swarm Parity (Captain/Crew/Drive/Issues)

Local-first port of Capy Swarms semantics. Cloud VMs map to isolated
git worktrees; Capy Drive maps to a per-path CAS store; the Issue
Board maps to atomic O_EXCL claims. All state is durable rows under
`<project>/.omo/swarm/<id>/` (or swarm.base_dir); a fresh SwarmStore
over the same directory re-plans identically (restart-safe Captain).

## Surfaces

- Config: `swarm` block in `config/schema/swarm.ts` (default off).
  `cloud_enabled` + `cloud_base_url`/`cloud_org_id`/`cloud_captain_id`
  + `CAPY_API_KEY` env opt into the Capy cloud goals API
  (`cloud-client.ts`); local mode never touches the network.
- Tools (gated on `swarm.enabled`, `plugin/tool-registry-swarm-tools.ts`):
  swarm_create/status/launch_crew/record_spend, swarm_drive_*,
  swarm_issue_*, swarm_send_message, swarm_ask_*, swarm_raise_limit,
  swarm_verify_prepare/record, swarm_execute, swarm_codemode_batch,
  swarm_cloud_*.
- Command: `/swarm` builtin (templates/swarm.ts).

## Invariants

- Limits checked in code before every step/dispatch/worktree start;
  at 100% spend the fleet parks and opens exactly one Ask; only a
  person (actor "user") may approve a limit raise.
- Drive writes are per-path CAS with writeId idempotent replay.
- Issue claims are atomic; losers get a refusal naming the owner.
- Subagent sends are vertical-only; crew lateral handoffs may be
  no_reply. Verifiers always get a fresh worktree, a second model
  family, and a kit with zero finder notes, beside a control.
- No raw session.prompt* under this directory (prompt-async gate).
