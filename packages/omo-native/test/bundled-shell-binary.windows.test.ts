import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { buildReleaseBinary, RELEASE_BINARY_TARGETS } from "../../../script/build-omo-binary"
import { bundledShellRelPaths } from "../../../script/bundled-shell-sidecar"
import { runProcessTree } from "../../../test-support/process-tree"
import { removeTreeSync } from "../../../test-support/remove-tree"
import { isolatedChildEnv } from "../../omo-senpi/scripts/qa/sandbox-child-env.mjs"

// As in bundled-shell.windows.test.ts, the promise is the fixture and the pinned senpi, so a missing shell fails this file.
const target = `windows-${process.arch}`
const promised = process.platform === "win32" && bundledShellRelPaths(target).length > 0

const MOCK_PROVIDER = join(import.meta.dir, "../../omo-senpi/scripts/qa/task-e2e-mock-provider.ts")
const RUN_TIMEOUT_MS = 120_000
// The build, when CI did not hand over a binary, and five runs.
const SETUP_TIMEOUT_MS = 960_000

const PROCESS_IMAGES = join(import.meta.dir, "../../../script/windows-process-images.ts")
// The shell waits for this child, so the shell's own executable is in the process list the child prints.
const COMMAND = `echo "omo-shell-marker $BASH_VERSION"; "$OMO_SHELL_TEST_BUN" list-shells.ts`
const LIST_SHELLS = `import { listWindowsProcessImages } from ${JSON.stringify(PROCESS_IMAGES)}
for (const image of listWindowsProcessImages()) if (image.endsWith("\\\\bash.exe")) console.log(image)
`

type BashResult = { readonly isError: boolean; readonly text: string }

type ToolEnd = {
  readonly type: "tool_execution_end"
  readonly toolName: string
  readonly isError: boolean
  readonly result: { readonly content: readonly { readonly text?: string }[] }
}

describe.skipIf(!promised)("bundled shell of a built Windows binary", () => {
  let root = ""
  let binary = ""
  let found: BashResult & { readonly shell: string }
  let restored: BashResult & { readonly shell: string }
  let lostAgain: BashResult & { readonly shell: string }
  let fresh: BashResult & { readonly shell: string }

  beforeAll(async () => {
    // The long spelling: the binary reports its own paths that way, tmpdir() may not (RUNNER~1).
    root = realpathSync.native(mkdtempSync(join(tmpdir(), "omo-shell-binary-")))
    binary = process.env["OMO_SHELL_TEST_BINARY"] ?? (await buildHostBinary(join(root, "build")))

    const intact = sandbox(join(root, "found"))
    found = { ...(await callBash(intact)), shell: shellDir(intact.home) }

    const damaged = sandbox(join(root, "damaged"))
    const provisioned = await runOmo(damaged, ["--version"])
    if (provisioned.status !== 0) throw new Error(`omo --version exited ${provisioned.status}\n${provisioned.stderr}`)
    const shell = shellDir(damaged.home)
    removeTreeSync(join(shell, "bash.exe"))
    restored = { ...(await callBash(damaged)), shell }

    removeTreeSync(join(shell, "bash.exe"))
    lostAgain = { ...(await callBash(damaged)), shell }

    removeTreeSync(shell)
    fresh = { ...(await callBash(damaged)), shell }

    console.log(`[${target}] tool results: ${JSON.stringify({ found, restored, lostAgain, fresh }, null, 2)}`)
  }, SETUP_TIMEOUT_MS)

  afterAll(() => removeTreeSync(root))

  test("one bash tool call runs in the provisioned bash.exe", () => expectBundledBash(found))

  test("a bash.exe deleted after provisioning is put back for the next start", () => expectBundledBash(restored))

  test("a bash.exe deleted a second time gives the no-shell message", () => {
    expect(lostAgain.isError).toBe(true)
    expect(lostAgain.text).toContain("No bash shell found.")
    expect(lostAgain.text).toContain("Searched Git Bash in:")
    expect(lostAgain.text).toContain(`Bundled shell invalid at ${lostAgain.shell}: Missing bash.exe`)
    // The npm recovery: a user of the single binary has no install to repeat (#17717).
    expect(lostAgain.text).not.toContain("optional dependencies")
  })

  test("deleting the shell folder asks for a fresh copy", () => expectBundledBash(fresh))

  function expectBundledBash(result: typeof found): void {
    const [marker, ...shells] = result.text.split(/\r?\n/)
    expect(result.isError).toBe(false)
    expect(marker).toMatch(/^omo-shell-marker \d+\.\d+\.\d+/)
    expect(shells).toContain(join(result.shell, "bash.exe"))
  }

  type Sandbox = ReturnType<typeof sandbox>

  function sandbox(base: string) {
    const home = join(base, "home")
    const cwd = join(base, "project")
    const temp = join(base, "tmp")
    const agentDir = join(home, ".omo", "agent")
    for (const dir of [agentDir, cwd, temp]) mkdirSync(dir, { recursive: true })
    // Without eval in the tool set the model calls bash directly.
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultTools: ["bash"] }))
    writeFileSync(join(cwd, "list-shells.ts"), LIST_SHELLS)
    writeFileSync(
      join(cwd, "mock-script.json"),
      JSON.stringify({
        parentSteps: [
          { type: "tool_call", name: "bash", arguments: { command: COMMAND } },
          { type: "text", text: "done" },
        ],
        childSteps: [],
      }),
    )
    return { home, cwd, env: childEnv(home, agentDir, temp) }
  }

  function childEnv(home: string, agentDir: string, temp: string): Record<string, string> {
    const env: Record<string, string> = isolatedChildEnv(process.env, agentDir)
    // Windows names it Path; a second spelling beside PATH would leave the winner to chance.
    for (const name of Object.keys(env)) if (/^path$/i.test(name)) delete env[name]
    return {
      ...env,
      PATH: join(env["SystemRoot"] ?? "C:\\Windows", "System32"),
      HOME: home,
      USERPROFILE: home,
      TEMP: temp,
      TMP: temp,
      OMO_SHELL_TEST_BUN: process.execPath,
      SENPI_WINDOWS_SHELL: "bundled",
    }
  }

  function runOmo(box: Sandbox, args: readonly string[]) {
    return runProcessTree(binary, args, {
      cwd: box.cwd,
      env: box.env,
      deadline: AbortSignal.timeout(RUN_TIMEOUT_MS),
    })
  }

  async function callBash(box: Sandbox): Promise<BashResult> {
    const run = await runOmo(box, [
      ...["-e", MOCK_PROVIDER, "--provider", "omo-mock", "--model", "mock-1"],
      ...["-p", "--mode", "json", "run the scripted command"],
    ])
    const calls = run.stdout
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .map((line): ToolEnd | { readonly type: "other" } => JSON.parse(line))
      .filter((event) => event.type === "tool_execution_end")
    const [call] = calls
    if (run.status !== 0 || calls.length !== 1 || call?.toolName !== "bash") {
      throw new Error(`omo made ${calls.length} tool calls and exited ${run.status}\n${run.stderr}\n${run.stdout}`)
    }
    return { isError: call.isError, text: call.result.content.map((part) => part.text ?? "").join("\n") }
  }
})

function shellDir(home: string): string {
  const runtimes = join(home, ".omo", "binary-runtime")
  const [version, ...others] = readdirSync(runtimes)
  if (version === undefined || others.length > 0) throw new Error(`expected one runtime in ${runtimes}`)
  return join(runtimes, version, "native", "shell", `win32-${process.arch}`)
}

async function buildHostBinary(outDir: string): Promise<string> {
  const release = RELEASE_BINARY_TARGETS.find((candidate) => candidate.target === target)
  if (release === undefined) throw new Error(`no release binary target ${target}`)
  const built = await buildReleaseBinary(release, { omoVersion: "0.0.0-test", omoAiVersion: "0.0.0-test", outDir })
  return built.binaryPath
}
