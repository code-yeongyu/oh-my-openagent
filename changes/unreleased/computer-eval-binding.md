### Added

- Senpi computer-use sessions can expose a consent-checked `computer` helper directly inside supported JavaScript and Python evaluation cells. The helper remains disabled by default, loads its engine only when invoked, and refuses stale or revoked cell contexts without exposing a registry tool or search entry.
