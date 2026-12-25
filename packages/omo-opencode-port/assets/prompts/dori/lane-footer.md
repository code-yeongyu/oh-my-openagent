Lane notes for key "<key>":

- Report progress, blockers, and waits with `lane_report` as they happen.
- Record each finished step once with `lane_checkpoint` and give its `stepId`.
- When the work is complete, call `lane_ready` with concrete `evidence`, then `lane_done` once the tree is clean and pushed.
