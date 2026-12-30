#!/usr/bin/env node
":" //; if [ "$OMO_RUNTIME" != node ]; then for b in "${BUN_INSTALL:-$HOME/.bun}/bin/bun" "$HOME/.bun/bin/bun"; do if [ -x "$b" ]; then exec "$b" --config=/dev/null --no-env-file --tsconfig-override=/dev/null "$0" "$@"; fi; done; if command -v bun >/dev/null 2>&1; then exec bun --config=/dev/null --no-env-file --tsconfig-override=/dev/null "$0" "$@"; fi; fi; if command -v node >/dev/null 2>&1; then exec node "$0" "$@"; fi; echo "omo: no JavaScript runtime found: put Node.js (>= 24) or Bun (>= 1.4) on PATH, or install the standalone omo: curl -fsSL https://get.omo.dev/install.sh | bash" >&2; exit 127
import "./lib/private-fds.js"
import { fileURLToPath } from "node:url"
import { ensureBunBinShim } from "./lib/bun-bin-shim.js"
import { maybeReexecUnderBun } from "./lib/bun-runtime.js"
import { cleanupLegacyServiceCredentials } from "./lib/legacy-service-credentials.js"
import { reportFatal, reportSetupFatal } from "./lib/fatal.js"
import { hostHelp } from "./lib/host-help.js"
import { applyOmoHomeFlag, OmoHomeFlagError } from "./lib/agent-dir.js"

async function main() {
  // #17049: first, so the launcher, the engine and everything they start resolve the omo home the caller chose.
  try {
    applyOmoHomeFlag()
  } catch (error) {
    if (!(error instanceof OmoHomeFlagError)) throw error
    process.stderr.write(`omo: ${error.message}\n`)
    process.exitCode = 2
    return
  }
  // Run before help and any runtime handoff. Only the process that removes the file can give notice.
  cleanupLegacyServiceCredentials(process.argv.slice(2))
  const help = hostHelp(process.argv.slice(2))
  if (help !== undefined) {
    console.log(help)
    return
  }
  // A machine that has bun runs omo on bun, whichever package manager installed it. A `bun add -g`
  // install is reached through a symlink in ~/.bun/bin, and node resolves the main module to its
  // real path, so this URL already points inside the bun global tree. Every bun is held to the
  // engine's floor (BUN_MIN_VERSION): a bun the user chose (that tree, or OMO_RUNTIME=bun) that is
  // too old stops with an upgrade message, any other old bun leaves the launch on node (#9563).
  // Only an explicit OMO_RUNTIME=node, or a machine without a usable bun, stays on node.
  const scriptPath = fileURLToPath(import.meta.url)
  // On an installed POSIX copy, swap line 1 for #!/bin/sh so line 2 (bun, then node) starts omo
  // without node on PATH (#15865). Keep Bun's bin symlinks, restoring only our legacy marked wrappers
  // before commands run. Windows retains the shipped Node shebang its shims are generated from.
  ensureBunBinShim({ scriptPath })
  const reexeced = await maybeReexecUnderBun({ scriptPath })
  if (!reexeced) {
    if (["login", "logout", "whoami"].includes(process.argv[2])) {
      const { runServiceAuthCommand } = await import("./lib/service-auth.generated.js")
      await runServiceAuthCommand(process.argv.slice(2))
    } else if (process.argv[2] === "sync") {
      const { runSyncCommand } = await import("./lib/service-auth.generated.js")
      await runSyncCommand(process.argv.slice(2))
    } else if (process.argv[2] === "account") {
      const { runAccountCommand } = await import("./lib/service-auth.generated.js")
      await runAccountCommand(process.argv.slice(2))
    } else if (process.argv[2] === "remote" && process.argv[3] === "attach") {
      const { runRemoteAttachLaunch } = await import("./lib/remote-attach-launch.js")
      const { runAttachTui } = await import("./lib/launcher.js")
      await runRemoteAttachLaunch({
        prepare: async () => {
          const { runRemoteAttachCommand } = await import("./lib/service-auth.generated.js")
          return runRemoteAttachCommand(process.argv.slice(2))
        },
        runTui: runAttachTui,
        reportError: (error) => {
          process.exitCode = reportFatal(error)
        },
        exit: () => process.exit(),
      })
    } else if (process.argv[2] === "__device-service-bootstrap") {
      const { runDeviceServiceBootstrapCommand } = await import("./lib/service-auth.generated.js")
      await runDeviceServiceBootstrapCommand()
    } else if (process.argv[2] === "remote" && process.argv[3] === "topic") {
      const { runRemoteTopicCommand } = await import("./lib/service-auth.generated.js")
      await runRemoteTopicCommand(process.argv.slice(2))
    } else if (process.argv[2] === "remote") {
      const { runRemoteCommand } = await import("./lib/service-auth.generated.js")
      await runRemoteCommand(process.argv.slice(2))
    } else if (process.argv[2] === "telemetry") {
      const { runTelemetryCommand } = await import("./lib/telemetry-command.js")
      process.exitCode = runTelemetryCommand(process.argv.slice(3))
    } else if (process.argv[2] === "setup") {
      try {
        const { runSetup } = await import("./lib/setup-import.js")
        await runSetup(process.argv.slice(3))
      } catch (error) {
        process.exitCode = reportSetupFatal(error)
      }
    } else {
      const { runLauncher } = await import("./lib/launcher.js")
      await runLauncher()
    }
  }
}

try {
  await main()
} catch (error) {
  process.exitCode = reportFatal(error)
}
