### Fixed

- Senpi edition: when the only rpc host of an agent dir is a shard host that the caller's key root cannot prove, `thread_list`, `thread_read` and `thread_close` now answer `host_identity_unproven` (as `thread_send` already did) instead of `host_unavailable` naming the default socket nothing serves. (#15357)
- Senpi edition: a `thread_create` (or any live thread call) on a device with no running host, whose engine host ensure then fails, answers `host_unavailable` with `details.reason: "host_not_started"` and the ensure's cause, instead of a bare unavailable socket. (#14376)
