// Literals the argv scan finds in reachable modules that are not this binary's argv: RPC record types, HTTP routes,
// the argv of a child process omo starts, another process's command line. Each is listed with its file and reason, and
// the list is exact both ways: a new finding that no row names and that is not here fails, and an entry the scan no
// longer finds fails, so the list only shrinks with the code.

type NotArgv = { readonly tokens: readonly string[]; readonly reason: string }

export const NOT_ARGV: Readonly<Record<string, NotArgv>> = {
  "packages/device-service-core/src/local-api/validate-command.ts": {
    tokens: ["alias", "device"],
    reason: "the local API's command target fields",
  },
  "packages/omo-config-core/src/loader/user-only-keys.ts": {
    tokens: [
      "claude_code",
      "computer",
      "device_service",
      "git_master",
      "memory",
      "model_capabilities",
      "monitor",
      "openclaw",
    ],
    reason: "sections of omo.jsonc whose keys a project's file cannot set freely",
  },
  "packages/omo-native/account-sign-in-events.ts": {
    tokens: ["code", "invite"],
    reason:
      "the sign-in routes `omo account sign-in --check` advertises in its ready event, read from stdout, not argv",
  },
  "packages/omo-native/bin/lib/engine-processes.js": {
    tokens: ["--internal-", "upgrade"],
    reason: "matches the command line of running engine processes, not omo's argv",
  },
  "packages/omo-native/bin/lib/install-setup-calls.js": {
    tokens: ["inventory", "pending", "stages", "summary", "target_roots"],
    reason: "the keys of the value install.setup.plan answers, not argv",
  },
  "packages/omo-native/bin/lib/process-list.js": {
    tokens: ["-ww", "-axo"],
    reason: "arguments of the ps child process the diagnostics core reads the process table with",
  },
  "packages/omo-native/bin/lib/reflection-lock.generated.js": {
    tokens: ["--batch", "-c"],
    reason: "arguments of the git child process the memory core runs",
  },
  "packages/account-core/src/keychain-helper/owner-marker.ts": {
    tokens: ["-a", "-s"],
    reason: "arguments of the macOS security child process",
  },
  "packages/omo-senpi/src/components/memory/desktop-sync/bootGate.ts": {
    tokens: ["--inspect"],
    reason: "reads NODE_OPTIONS of the running runtime",
  },
  "packages/omo-senpi/src/components/remote/attach.ts": {
    tokens: ["set_project_setting", "set_project_trust"],
    reason: "engine RPC record types an attach refuses to send",
  },
  "packages/omo-senpi/src/components/remote/sessions.ts": {
    tokens: ["device"],
    reason: "a session target's field",
  },
  "packages/omo-senpi/src/components/thread/endpoint-controls.ts": {
    tokens: [
      "extension_ui_response",
      "get_messages",
      "get_protocol_info",
      "get_state",
      "list_sessions",
      "rename",
      "set_model",
      "set_reasoning",
      "set_session_name",
      "subscribe",
    ],
    reason: "engine RPC record types",
  },
  "packages/omo-senpi/src/components/thread/remote/alias-registry.ts": {
    tokens: ["claim", "of", "release", "rename", "resolve", "transfer"],
    reason: "the alias service's HTTP routes",
  },
  "packages/senpi-desktop-engine/src/acquire.ts": {
    tokens: ["-musl"],
    reason: "a platform package name suffix",
  },
  "packages/senpi-task/src/runners/rpc-host/read-rpc-diagnostic.ts": {
    tokens: ["get_entries", "get_messages", "get_protocol_info", "list_sessions"],
    reason: "engine RPC record types",
  },
  "packages/utils/src/runtime/git-bash.ts": {
    tokens: ["--id", "--source", "-e"],
    reason: "arguments of the winget child process",
  },
}
