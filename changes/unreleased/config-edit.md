### Added

- The omo SDK's `config` namespace can now change model routing and typed engine settings, and undo the change, without ever touching auth or key files.
  - `config.edit({ file, edits, acknowledge? })` writes allowlisted keys to your omo config (`omo_user`, `omo_project`) or engine settings (`engine_global`, `engine_project`). It keeps comments and every untouched key, leaves a timestamped backup beside the file, and answers a receipt. It refuses before writing anything when a key is outside the allowlist, a value has the wrong shape, the file would no longer load, the file is a symlink, or the configuration check blocks the edit and you have not acknowledged that rule.
  - `config.revert({ receipt })` restores the file from that backup, but only while the file is still exactly as the edit left it. Otherwise it answers `changed_since_edit` and leaves your later change alone.
