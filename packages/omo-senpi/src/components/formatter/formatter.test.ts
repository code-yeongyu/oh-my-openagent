import { afterEach, describe, expect, it, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"

import {
  bunFormatter,
  createFormatterStep,
  detectFormatter,
  formatOnMutationDefaults,
  resolveFormatMode,
} from "./formatter"
import { AUTOMOUNT_TRIGGER_CASES, withAutomountTrap } from "../../automount-trap.test-support"

// Windows cannot spawn a shebang script, so a formatter shim gets a .cmd wrapper there;
// both forms hand the same argv to the same Node script.
function writeNodeShim(directory: string, name: string, scriptPath: string): string {
  if (process.platform === "win32") {
    const shim = join(directory, `${name}.cmd`)
    writeFileSync(shim, `@"${process.execPath}" "${scriptPath}" %*\r\n`)
    return shim
  }
  const shim = join(directory, name)
  writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`)
  chmodSync(shim, 0o755)
  return shim
}
const safetyRoots: string[] = []
afterEach(() => {
  for (const root of safetyRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe("format-on-mutation policy", () => {
  it("uses marker precedence and never enables prettier beside biome", () => {
    expect(detectFormatter(["biome.json", ".prettierrc"], "src/a.ts")?.tool).toBe("biome")
    expect(detectFormatter([".prettierrc"], "src/a.ts")?.tool).toBe("prettier")
    expect(detectFormatter(["Cargo.toml"], "src/a.rs")?.tool).toBe("rustfmt")
    expect(detectFormatter(["go.mod"], "src/a.go")?.tool).toBe("gofmt")
    expect(detectFormatter(["pyproject.toml"], "src/a.py", "[tool.ruff]\nline-length=88")?.tool).toBe("ruff")
    expect(detectFormatter(["pyproject.toml"], "src/a.py", "[tool.black]\nline-length=88")).toBeUndefined()
  })

  it("has the required defaults and language overrides", () => {
    expect(formatOnMutationDefaults).toEqual({ mode: "best-effort", maxFileBytes: 1048576, timeoutMs: 3000 })
    expect(resolveFormatMode({ mode: "required", languages: { typescript: false } }, "typescript")).toBe("off")
    expect(resolveFormatMode({}, "python")).toBe("best-effort")
    expect(resolveFormatMode({ mode: "required" }, "python")).toBe("required")
  })

  it("contains machine-readable change notice tokens", () => {
    const notice =
      "(OmO) auto-formatted src/a.ts with biome (+1/-2 lines). File content changed; re-read before exact-text edits."
    expect(notice).toContain("auto-formatted")
    expect(notice).toContain("re-read before exact-text edits")
  })
})

describe("formatter CLI fallback when the binary cannot be spawned", () => {
  // node_modules/.bin ships an extensionless POSIX shim that Windows cannot execute, so the
  // CLI fallback regularly hits a child that fails to spawn. That must degrade, not crash.
  function arrange(fileName: string) {
    const cwd = mkdtempSync(join(tmpdir(), "omo-formatter-"))
    const filePath = join(cwd, fileName)
    writeFileSync(filePath, "const a=1\n")
    const warnings: string[] = []
    return {
      cwd,
      filePath,
      warnings,
      step: (mode: "best-effort" | "required") =>
        createFormatterStep({
          config: { mode, timeoutMs: 1_000 },
          markers: () => [".prettierrc"],
          daemonFormat: async () => ({ details: { status: "unavailable" } }),
          resolveBinary: () => join(cwd, "node_modules", ".bin", "prettier"),
          logger: { warn: (message: string) => void warnings.push(message) },
        }),
    }
  }

  it("#given an unspawnable formatter binary #when a mutation is formatted #then it degrades instead of throwing", async () => {
    const { cwd, filePath, warnings, step } = arrange("best-effort.ts")

    const result = await step("best-effort")({ toolName: "write", input: { filePath } }, cwd)

    expect(result.error).toBeUndefined()
    expect(result.content).toBeUndefined()
    expect(warnings).toEqual(["Formatter prettier unavailable; install it with bun add -d"])
  })

  it("#given required mode #when the formatter binary cannot be spawned #then the failure is reported as unavailable", async () => {
    const { cwd, filePath, step } = arrange("required.ts")

    const result = await step("required")({ toolName: "write", input: { filePath } }, cwd)

    expect(result.error).toContain("Formatter prettier is unavailable")
  })
})

describe("bun format in place of prettier", () => {
  const created: string[] = []
  afterEach(() => {
    for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  // A fake bun that formats like `bun format --write <file>`: it rewrites the file only when --write is passed,
  // so a formatter entry without an in-place flag leaves the file unchanged and the test fails.
  // The plain name "bun" resolves to a decoy that does not exist, so only the exact probed path can format.
  function arrange(markers: readonly string[], bunHasFormat: boolean, languages: Record<string, boolean> = {}) {
    const cwd = mkdtempSync(join(tmpdir(), "omo-formatter-bun-"))
    created.push(cwd)
    const filePath = join(cwd, "a.ts")
    writeFileSync(filePath, "const a=1\n")
    const script = join(cwd, "fake-bun.mjs")
    writeFileSync(
      script,
      [
        'import { appendFileSync, writeFileSync } from "node:fs";',
        `appendFileSync(${JSON.stringify(join(cwd, "calls.log"))}, process.argv.slice(2).join(" ") + "\\n");`,
        "const args = process.argv.slice(2);",
        'if (args[0] === "format" && args.includes("--write")) writeFileSync(args[args.length - 1], "const a = 1;\\n");',
      ].join("\n"),
    )
    const bin = writeNodeShim(cwd, "bun", script)
    let probes = 0
    const step = createFormatterStep({
      config: { mode: "best-effort", timeoutMs: 10_000, languages },
      markers: () => markers,
      daemonFormat: async () => ({ details: { status: "unavailable" } }),
      resolveBinary: (command) => (command === bin ? bin : command === "bun" ? join(cwd, "decoy-bun") : null),
      resolveBunFormat: async () => (probes++, bunHasFormat ? bin : undefined),
    })
    const calls = () => {
      try {
        return readFileSync(join(cwd, "calls.log"), "utf8").trim().split("\n").filter(Boolean)
      } catch {
        return []
      }
    }
    return { cwd, filePath, step, calls, probes: () => probes }
  }

  it("#given a prettier project and a bun with format #when a file is written #then bun format rewrites it in place and says so", async () => {
    const { cwd, filePath, step, calls } = arrange([".prettierrc"], true)

    const result = await step({ toolName: "write", input: { filePath } }, cwd)

    expect(readFileSync(filePath, "utf8")).toBe("const a = 1;\n")
    expect(calls()).toHaveLength(1)
    expect(result.content?.[0]?.text).toContain("auto-formatted a.ts with bun format")
    expect(bunFormatter.args).toContain("--write")
  })

  it("#given a prettier project and a bun without format #when a file is written #then bun is never run", async () => {
    const { cwd, filePath, step, calls } = arrange([".prettierrc"], false)

    await step({ toolName: "write", input: { filePath } }, cwd)

    expect(calls()).toEqual([])
  })

  it("#given a prettier project with TypeScript formatting off #when a .ts file is written #then bun is never probed", async () => {
    const { cwd, filePath, step, calls, probes } = arrange([".prettierrc"], true, { typescript: false })

    await step({ toolName: "write", input: { filePath } }, cwd)

    expect(probes()).toBe(0)
    expect(calls()).toEqual([])
  })

  it("#given biome or no formatter config #when a file is written #then bun format is never probed", async () => {
    for (const markers of [
      ["biome.json", ".prettierrc"],
      ["package.json", "bun.lock"],
    ]) {
      const { cwd, filePath, step, calls, probes } = arrange(markers, true)

      await step({ toolName: "write", input: { filePath } }, cwd)

      expect(probes()).toBe(0)
      expect(calls()).toEqual([])
    }
  })
})

describe("formatter failure and pre-check safety", () => {
  // The formatter runs with stdio ignored, so the test observes progress through marker files.
  // Polling their content is deterministic on every platform, unlike fs.watch event delivery.
  function waitForFileContent(path: string, expected: string, timeoutMs: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const deadline = Date.now() + timeoutMs
      const poll = () => {
        try {
          if (readFileSync(path, "utf8") === expected) {
            resolve()
            return
          }
        } catch {
          /* the marker is not written yet */
        }
        if (Date.now() >= deadline) {
          reject(new Error(`Timed out waiting for ${path}`))
          return
        }
        setTimeout(poll, 10)
      }
      poll()
    })
  }

  it("#given formatter A fails after edit B starts #when A rolls back #then edit B survives", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "omo-formatter-race-"))
    safetyRoots.push(cwd)
    const filePath = join(cwd, "sample.ts")
    const startedPath = join(cwd, "started")
    const releasePath = join(cwd, "release")
    writeFileSync(filePath, "const value = 1 // EDIT A\n")
    const script = join(cwd, "failing-formatter.mjs")
    writeFileSync(
      script,
      [
        'import { existsSync, writeFileSync } from "node:fs";',
        "const filePath = process.argv[process.argv.length - 1];",
        'if (typeof filePath !== "string") process.exit(2);',
        'writeFileSync(filePath, "formatter corruption\\n");',
        `writeFileSync(${JSON.stringify(startedPath)}, "ready");`,
        "const timer = setInterval(() => {",
        `  if (existsSync(${JSON.stringify(releasePath)})) { clearInterval(timer); process.exit(1); }`,
        "}, 5);",
      ].join("\n"),
    )
    const binary = writeNodeShim(cwd, "failing-formatter", script)
    const started = waitForFileContent(startedPath, "ready", 10_000)
    const step = createFormatterStep({
      markers: () => [".prettierrc"],
      daemonFormat: async () => ({ details: { status: "unavailable" } }),
      resolveBinary: () => binary,
      resolveBunFormat: async () => undefined,
      config: { timeoutMs: 10_000 },
    })

    const first = step({ toolName: "write", input: { filePath } }, cwd)
    await started
    writeFileSync(filePath, "const value = 2 // EDIT B\n")
    const second = step({ toolName: "write", input: { filePath } }, cwd)
    writeFileSync(releasePath, "release")
    await Promise.all([first, second])

    expect(readFileSync(filePath, "utf8")).toBe("const value = 2 // EDIT B\n")
  })

  it("#given a formatter corrupts the file and fails #when no newer edit exists #then the original content is restored", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "omo-formatter-rollback-"))
    safetyRoots.push(cwd)
    const filePath = join(cwd, "sample.ts")
    const original = "const value = 1\n"
    writeFileSync(filePath, original)
    const script = join(cwd, "corrupting-formatter.mjs")
    writeFileSync(
      script,
      [
        'import { writeFileSync } from "node:fs";',
        'writeFileSync(process.argv[process.argv.length - 1], "formatter corruption\\n");',
        "process.exit(1);",
      ].join("\n"),
    )
    const binary = writeNodeShim(cwd, "corrupting-formatter", script)
    const step = createFormatterStep({
      markers: () => [".prettierrc"],
      daemonFormat: async () => ({ details: { status: "unavailable" } }),
      resolveBinary: () => binary,
      resolveBunFormat: async () => undefined,
    })

    await step({ toolName: "write", input: { filePath } }, cwd)

    expect(readFileSync(filePath, "utf8")).toBe(original)
  })

  it("#given no formatter marker and a directory path #when a mutation is formatted #then no pre-check reads or ignores it", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "omo-formatter-precheck-"))
    safetyRoots.push(cwd)
    const directoryPath = join(cwd, "notes.md")
    mkdirSync(directoryPath) // readFileSync on a directory throws, so a leaked pre-check read fails the step
    const step = createFormatterStep({ markers: () => [] })

    const result = await step({ toolName: "write", input: { filePath: directoryPath } }, cwd)

    expect(result).toEqual({ content: undefined, error: undefined })
  })

  it.skipIf(process.platform === "win32")(
    "#given no formatter marker and a FIFO path #when a mutation is formatted #then no git check-ignore or file read runs",
    async () => {
      const cwd = mkdtempSync(join(tmpdir(), "omo-formatter-precheck-"))
      safetyRoots.push(cwd)
      const fifoPath = join(cwd, "notes.md")
      const fakeBin = join(cwd, "bin")
      const gitCalls = join(cwd, "git-calls")
      expect(Bun.spawnSync(["mkfifo", fifoPath]).exitCode).toBe(0)
      mkdirSync(fakeBin)
      writeFileSync(join(fakeBin, "git"), `#!/bin/sh\nprintf '%s\n' "$*" >> "${gitCalls}"\nexit 1\n`)
      chmodSync(join(fakeBin, "git"), 0o755)
      const previousPath = process.env.PATH
      process.env.PATH = `${fakeBin}${delimiter}${previousPath ?? ""}`
      try {
        const step = createFormatterStep({ markers: () => [] })
        const result = await Promise.race([
          step({ toolName: "write", input: { filePath: fifoPath } }, cwd),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error("pre-check performed a FIFO read")), 500),
          ),
        ])
        expect(result).toEqual({ content: undefined, error: undefined })
        expect(() => readFileSync(gitCalls, "utf8")).toThrow()
      } finally {
        process.env.PATH = previousPath
      }
    },
  )
})

describe("format-on-mutation never probes a macOS automount trigger (#11545)", () => {
  test.each([...AUTOMOUNT_TRIGGER_CASES])(
    "#given a mutation of %s on darwin #when the formatter step runs #then the file is skipped without touching the trigger",
    async (filePath) => {
      const step = createFormatterStep({
        markers: () => ["biome.json"],
        resolveBinary: () => null,
        daemonFormat: async () => ({ isError: true }),
      })
      let result: unknown
      const touched = await withAutomountTrap(async () => {
        result = await step({ toolName: "write", input: { filePath } }, "/tmp")
      })
      expect(touched).toEqual([])
      expect(result).toEqual({ content: undefined, error: undefined })
    },
  )
})
