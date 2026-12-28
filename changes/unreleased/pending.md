### Fixed

- Linux: a session host started from an SSH or terminal login no longer ends when that login closes. Without lingering it stays in the login session instead of moving under the user's systemd manager, and `omo daemon run --pinned` names `loginctl enable-linger` (#PR).
- Linux: a host started inside a unit or slice with a memory limit keeps that limit when it moves into its own scope (#PR).

<!-- changes-log: packages/omo-native/changes.md -->
## 2026-12-28 - The host scope keeps its caller's lifetime and limits (#PR)

Since #14341 a Linux host supervisor moves itself into a scope of the user's systemd manager, so that one OOM-killed child does not end every session. That manager, and the scope with it, ends about 10 seconds after the last login session unless the user lingers, while a process left in the login session's scope goes on. The supervisor now stays there when the user does not linger; such a scope has `OOMPolicy=continue` already. When it does move, the scope goes into the caller's slice with the smallest `memory.max` above the caller, no longer always 90% of the machine's memory.
