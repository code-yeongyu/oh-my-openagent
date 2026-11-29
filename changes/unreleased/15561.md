### Changed

- Internal: the memory worker's run reconciliation is split into one module per responsibility (the pass over run directories, the per-ledger resume/settle decision, and the dead-supervisor child escalation) with no behaviour change ([#15540](https://github.com/code-yeongyu/oh-my-openagent/issues/15540)).
