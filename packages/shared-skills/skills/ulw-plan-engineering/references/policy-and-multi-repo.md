# Policy, enterprise and multi-repo use

## Central policy with repository overrides

The profile reads policy from the repository's own instruction surface, in this order (later wins): the harness's configured rules (AGENTS.md hierarchy, `.omo/rules/*.md`), an optional engineering policy document the repository chooses to keep (`docs/ENGINEERING-POLICY.md` or the path AGENTS.md names), then the typed flag. A policy document may pin: the minimum profile per work type or path, the ADR location and numbering, the glossary location, the review round limit, whether issue publication is allowed, and the tracker. Nothing here requires a new configuration schema; a repository without a policy document gets the defaults in `profiles.md`.

An organisation that wants one policy across repositories keeps it in the shared rules it already distributes (an AGENTS.md fragment, a rules bundle, a pinned skills version) and lets each repository override by path. Skill versions are pinned by the harness installation, not by the plan.

## Cross-repo and multi-repo plans

- The plan's `### Engineering contract` carries a **cross-repo dependency graph**: repository -> depends on -> contract version -> migration order (expand producer, migrate consumers, contract producer).
- Each repository's slices are separate todos with `Blocked by:` edges across repositories spelled out; the dependency matrix names the repository per row.
- Contract tests sit on both sides of every shared contract; the plan names where they run.
- Coordinated execution: one plan per repository under `.omo/plans/` of that repository, or one plan in the coordinating repository with todos that name the other repositories' worktrees; ulw-execute's worktree and delivery options do the rest.

## Tracker-agnostic, opt-in publication

Publishing slices as issues or tickets happens only when the user explicitly authorizes it in this session, after approval. The shape is the slice (title, what it delivers, acceptance criteria, blocked by). Targets: GitHub or GitLab or Forgejo issues through the harness's existing `github` skill or the tracker's CLI/API, or local Markdown (one file per ticket under `.omo/tickets/<slug>/NN-<title>.md`, numbered in dependency order). Never publish during planning, never without the authorization, never to a tracker the repository does not already use.
