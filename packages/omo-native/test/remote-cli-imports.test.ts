// Architecture contract G2 (design one-remote-module v8-core r2, omo#13414): the `omo remote` and `omo thread` CLI files
// may import only the remote module's public entries (components/remote/index: the person factory; admin: the device-service
// administration) and its types module, their own args/render/exit helpers and `node:*`; every
// other import is an offender listed below with the PR that removes it. The list may only shrink: a new import outside
// the rule fails, and so does a listed offender that no longer exists (remove its line in the PR that fixes it).
import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { REMOTE_SDK_ENTRY } from "../../../script/remote-import-guard-rules.ts"

const NATIVE = join(import.meta.dir, "..")

const OFFENDERS: readonly string[] = [
  // 4c-1 leaves these: `enable` and the session verbs still run on their own connection.
  "remote-entry.ts -> ../account-core/src/keystore",
  "remote-entry.ts -> ./account-show",
  "remote-entry.ts -> ./bin/lib/agent-dir.js",
  "remote-entry.ts -> ./device-service-handoff",
  "remote-local.ts -> ./account-show",
  "remote-local.ts -> ./package.json",
  "remote-permission-preset.ts -> ./bin/lib/agent-dir.js",
  "remote-permission-preset.ts -> ./bin/lib/jsonc.js",
  // 4c-2: the session verbs and attach move onto sessions.* and attach().
  "remote-attach-dialogs.ts -> ../omo-senpi/src/components/thread/remote/dialog-mirror",
  "remote-attach-presentation.ts -> ../omo-senpi/src/components/thread/remote/outcome",
  "remote-opt-out.ts -> ./bin/lib/agent-dir.js",
  "remote-permission-preset.ts -> ../omo-senpi/src/components/thread/contracts/permission-presets",
  "remote-session-args.ts -> ../omo-senpi/src/components/thread/contracts/fields",
  // The bootstrap body the internal entry hands the service client (service.bootstrap runs it; design B4).
  "remote-bootstrap.ts -> ./package.json",
  // omo#15032 moves these onto the omo SDK's deviceService.* (remote/admin.ts would only re-export the same dependency).
  "remote-bootstrap.ts -> ../device-service-core/src/index.ts",
  "remote-cold-wake.ts -> ../device-service-core/src/index.ts",
]

// The display escaping helper and its omo-native mirror are dependency-free leaf modules, allowed like node:*.
const DISPLAY_ESCAPE: ReadonlySet<string> = new Set(["./display-escape.js", "@oh-my-opencode/utils/escape-for-display"])

const allowed = (specifier: string): boolean =>
  specifier.startsWith("node:") ||
  DISPLAY_ESCAPE.has(specifier) ||
  specifier === "./sdk.ts" ||
  /^\.\/(remote-[\w-]+|thread-[\w-]+\.js)$/.test(specifier) ||
  /^\.\.\/omo-senpi\/src\/components\/remote\/(index|types|admin)$/.test(specifier)

function cliFiles(): string[] {
  // The SDK entry shares the remote- prefix but is the module exported, not a CLI file (G1's REMOTE_SDK_ENTRY).
  const remote = readdirSync(NATIVE).filter(
    (name) =>
      /^remote-.*\.ts$/.test(name) &&
      !name.endsWith(".test.ts") &&
      !REMOTE_SDK_ENTRY.has(`packages/omo-native/${name}`),
  )
  const thread = readdirSync(join(NATIVE, "bin", "lib"))
    .filter((name) => /^thread.*\.js$/.test(name))
    .map((name) => `bin/lib/${name}`)
  return [...remote, ...thread]
}

// Bun's transpiler drops type-only imports, which the rule exempts.
function violations(): string[] {
  const found: string[] = []
  for (const file of cliFiles()) {
    const transpiler = new Bun.Transpiler({ loader: file.endsWith(".js") ? "js" : "ts" })
    for (const entry of transpiler.scanImports(readFileSync(join(NATIVE, file), "utf8")))
      if (!allowed(entry.path)) found.push(`${file} -> ${entry.path}`)
  }
  return found.sort()
}

describe("omo remote / omo thread CLI imports (G2)", () => {
  test("#given the CLI files #when their imports are scanned #then only the listed offenders break the rule", () => {
    expect(cliFiles()).toContain("remote-local.ts")
    expect(cliFiles()).toContain("bin/lib/thread.js")
    expect(violations()).toEqual([...OFFENDERS].sort())
  })

  test("#given the scanner #when a forbidden import is present #then it is reported", () => {
    const transpiler = new Bun.Transpiler({ loader: "ts" })
    const scanned = transpiler
      .scanImports(
        'import { createOmoSdk } from "./sdk.ts"\nimport { loadPluginConfigRuntime } from "./sdk-config-runtime.ts"\nimport { x } from "../omo-senpi/src/components/thread/remote/remote-ops"\nexport const y = [createOmoSdk, loadPluginConfigRuntime, x]',
      )
      .map((entry) => entry.path)
    expect(scanned.filter((path) => !allowed(path))).toEqual([
      "./sdk-config-runtime.ts",
      "../omo-senpi/src/components/thread/remote/remote-ops",
    ])
  })
})
