import { describe, expect, mock, test } from "bun:test"
import { channelPackageSpec, releaseChannel, updateTarget } from "../bin/lib/package-paths.js"

// updateTarget reads the version of the install it is pointed at and falls back to this package's own
// manifest, so the expected spelling follows the package channel (`omo-ai` stable, `omo-ai@beta` prerelease).
const SPEC = channelPackageSpec()
import { NPM_PROBE_TIMEOUT_MS, npmMajorVersion, SAFE_INSTALL_SCRIPTS } from "../bin/lib/npm-allow-scripts.js"
import { formatUpdateCommand, formatVersionChange, isPrintOnlyUpdate, runSelfUpdate } from "../bin/lib/self-update.js"

// These cases cover the spawn mechanics on the registry-unreachable path, which keeps the unpinned
// channel spec; the pinned path lives in self-update-pinned-target.test.ts.
const offline = { fetchDistTags: () => null }
function unconfirmedNotice(version: string): string {
  return `omo: could not confirm the ${releaseChannel(version)} omo-ai version from the npm registry; installing the unpinned ${channelPackageSpec(version)}`
}

function bunRoot(path: string): string {
  return path.replace(/\\/g, "/")
}

describe("updateTarget", () => {
  describe("#given a Bun global install layout", () => {
    test("#then the command is bun add -g and BUN_INSTALL is the prefix, not a --cwd into the package", () => {
      const root = bunRoot("/tmp/custom-bun/install/global/node_modules/omo-ai")
      expect(updateTarget(root)).toEqual({
        manager: "bun",
        command: `bun add -g --trust ${SPEC}`,
        argv: ["bun", "add", "-g", "--trust", SPEC],
        env: { BUN_INSTALL: "/tmp/custom-bun" },
      })
    })

    test("#then a Windows-style Bun path still yields bun add -g with BUN_INSTALL at the bun root", () => {
      const root = String.raw`C:\Users\omo user\.bun\install\global\node_modules\omo-ai`
      expect(updateTarget(root, "win32")).toEqual({
        manager: "bun",
        command: `bun add -g --trust ${SPEC}`,
        argv: ["bun", "add", "-g", "--trust", SPEC],
        env: { BUN_INSTALL: "C:/Users/omo user/.bun" },
      })
    })

    test("#then a path with shell metacharacters is carried in BUN_INSTALL, not quoted into the command", () => {
      const root = "/tmp/custom $HOME's bun/install/global/node_modules/omo-ai"
      const target = updateTarget(root)
      expect(target.command).toBe(`bun add -g --trust ${SPEC}`)
      expect(target.env).toEqual({ BUN_INSTALL: "/tmp/custom $HOME's bun" })
    })
  })

  describe("#given an npm or unknown layout", () => {
    test("#then the command stays npm i -g with npm argv and no BUN_INSTALL overlay", () => {
      expect(updateTarget("/tmp/prefix/lib/node_modules/omo-ai")).toEqual({
        manager: "npm",
        command: `npm i -g ${SPEC}`,
        argv: ["npm", "i", "-g", SPEC],
      })
    })
  })
})

describe("omo self-update", () => {
  describe("#given a resolved update target", () => {
    const bunUpdate = {
      manager: "bun",
      command: `bun add -g --trust ${SPEC}`,
      argv: ["bun", "add", "-g", SPEC],
      env: { BUN_INSTALL: "/tmp/custom-bun" },
    }
    const npmUpdate = {
      manager: "npm",
      command: `npm i -g ${SPEC}`,
      argv: ["npm", "i", "-g", SPEC],
    }

    describe("#when --dry-run or --print is requested", () => {
      for (const args of [
        ["update", "--dry-run"],
        ["update", "--print"],
        ["update", "--self", "--dry-run"],
      ]) {
        test(`#then ${args.join(" ")} prints the command and does not spawn`, async () => {
          const spawned: unknown[] = []
          const lines: string[] = []
          const code = await runSelfUpdate(args, {
            resolveUpdate: () => bunUpdate,
            ...offline,
            readInstalled: () => ({ omo: "5.0.0", engine: "2026.9.29" }),
            run: async (...call: unknown[]) => {
              spawned.push(call)
              return { status: 0, signal: null }
            },
            log: (line) => lines.push(line),
            error: (line) => lines.push(`err:${line}`),
          })
          expect(isPrintOnlyUpdate(args)).toBe(true)
          expect(code).toBe(0)
          expect(spawned).toEqual([])
          expect(lines).toEqual([unconfirmedNotice("5.0.0"), formatUpdateCommand(bunUpdate)])
        })
      }
    })

    describe("#when omo update runs", () => {
      test("#then it spawns the resolved argv, overlays BUN_INSTALL, and prints before/after versions", async () => {
        const spawned: Array<{ command: string; args: string[]; env: NodeJS.ProcessEnv }> = []
        const lines: string[] = []
        let reads = 0
        const code = await runSelfUpdate(["update"], {
          resolveUpdate: () => bunUpdate,
          ...offline,
          env: { PATH: "/usr/bin", BUN_INSTALL: "/wrong" },
          readInstalled: () => {
            reads += 1
            return reads === 1
              ? { omo: "5.0.0-0.beta.88", engine: "2026.9.1" }
              : { omo: "5.0.0-0.beta.89", engine: "2026.9.24" }
          },
          run: async (command, args, options = {}) => {
            spawned.push({ command, args, env: options.env ?? {} })
            return { status: 0, signal: null }
          },
          log: (line) => lines.push(line),
          error: (line) => lines.push(`err:${line}`),
        })
        expect(code).toBe(0)
        expect(spawned).toEqual([
          {
            command: "bun",
            args: ["add", "-g", SPEC],
            env: { PATH: "/usr/bin", BUN_INSTALL: "/tmp/custom-bun" },
          },
        ])
        expect(lines).toEqual([
          unconfirmedNotice("5.0.0-0.beta.88"),
          `omo is updated via bun: bun add -g --trust ${SPEC}`,
          "omo 5.0.0-0.beta.88 -> 5.0.0-0.beta.89 (engine: senpi 2026.9.24)",
        ])
        expect(
          formatVersionChange(
            { omo: "5.0.0-0.beta.88", engine: "2026.9.1" },
            { omo: "5.0.0-0.beta.89", engine: "2026.9.24" },
          ),
        ).toBe("omo 5.0.0-0.beta.88 -> 5.0.0-0.beta.89 (engine: senpi 2026.9.24)")
      })

      test("#then an npm-managed install spawns npm i -g without a BUN_INSTALL overlay", async () => {
        const spawned: Array<{ command: string; args: string[]; env: NodeJS.ProcessEnv }> = []
        const code = await runSelfUpdate(["update"], {
          resolveUpdate: () => npmUpdate,
          ...offline,
          env: { PATH: "/usr/bin" },
          readInstalled: () => ({ omo: "1.0.0", engine: "1" }),
          run: async (command, args, options = {}) => {
            spawned.push({ command, args, env: options.env ?? {} })
            return { status: 0, signal: null }
          },
          log: () => {},
        })
        expect(code).toBe(0)
        expect(spawned).toEqual([
          {
            command: "npm",
            args: ["i", "-g", SPEC],
            env: { PATH: "/usr/bin" },
          },
        ])
      })
    })

    describe("#when the package manager fails", () => {
      test("#then a non-zero status exits non-zero with the manual command and skips the version line", async () => {
        const lines: string[] = []
        const errors: string[] = []
        const code = await runSelfUpdate(["update"], {
          resolveUpdate: () => bunUpdate,
          ...offline,
          readInstalled: () => ({ omo: "5.0.0-0.beta.88", engine: "x" }),
          run: async () => ({ status: 7, signal: null }),
          log: (line) => lines.push(line),
          error: (line) => errors.push(line),
        })
        expect(code).toBe(7)
        expect(lines).toEqual([
          unconfirmedNotice("5.0.0-0.beta.88"),
          `omo is updated via bun: bun add -g --trust ${SPEC}`,
        ])
        expect(errors).toEqual([`omo: update failed; retry with: bun add -g --trust ${SPEC}`])
      })

      test("#then a spawn error exits 1 with the same retry command", async () => {
        const errors: string[] = []
        const code = await runSelfUpdate(["update"], {
          resolveUpdate: () => npmUpdate,
          ...offline,
          readInstalled: () => ({ omo: "1.0.0", engine: "1" }),
          run: async () => {
            throw new Error("ENOENT")
          },
          log: () => {},
          error: (line) => errors.push(line),
        })
        expect(code).toBe(1)
        expect(errors).toEqual([`omo: update failed; retry with: npm i -g ${SPEC}`])
      })
    })
  })
})

// #9281: npm >= 11 gets the safe install scripts allowed so its warning and its broken suggested
// command never appear; an older npm must not receive an unknown option. The manager is chosen
// first, so only an npm install ever asks npm for its version, and usage answers ask nothing.
describe("self update npm allow-scripts", () => {
  const NPM_ROOT = "/prefix/lib/node_modules/omo-ai"
  const BUN_ROOT = `/home/someone${"/.bun/install/global/node_modules/omo-ai"}`
  const update = async (args: string[], root: string, major: number) => {
    const npmMajor = mock(() => major)
    const run = mock((_command: string, _argv: string[]) => Promise.resolve({ status: 0, signal: null }))
    let reads = 0
    const exit = await runSelfUpdate(args, {
      root,
      platform: "linux",
      npmMajor,
      fetchDistTags: () => ({ latest: "5.0.1", beta: "5.0.1" }),
      readInstalled: () => ({ omo: ++reads === 1 ? "5.0.0" : "5.0.1", engine: "1.0.0" }),
      log: () => {},
      error: () => {},
      run,
    })
    return { exit, npmMajor, run, commands: run.mock.calls.map(([command, argv]) => [command, ...argv].join(" ")) }
  }

  test("#given npm 11 #when the update installs #then npm receives the spec followed by the allowed scripts", async () => {
    const { exit, npmMajor, commands } = await update(["update"], NPM_ROOT, 11)
    expect(exit).toBe(0)
    expect(npmMajor).toHaveBeenCalledTimes(1)
    expect(commands).toEqual([`npm i -g omo-ai@5.0.1 --allow-scripts=${SAFE_INSTALL_SCRIPTS.join(",")}`])
  })

  test("#given npm 9 #when the update installs #then no unknown option reaches npm", async () => {
    const { exit, commands } = await update(["update"], NPM_ROOT, 9)
    expect(exit).toBe(0)
    expect(commands).toEqual(["npm i -g omo-ai@5.0.1"])
  })

  test("#given a bun global install #when the update installs #then npm is never asked for its version", async () => {
    const { exit, npmMajor, commands } = await update(["update"], BUN_ROOT, 11)
    expect(exit).toBe(0)
    expect(npmMajor).not.toHaveBeenCalled()
    expect(commands).toEqual(["bun add -g --trust omo-ai@5.0.1"])
  })

  test.each([
    [["update", "--help"], 0],
    [["update", "--no-such-flag"], 2],
  ])("#given %j #when update answers usage #then no package manager is called", async (args, code) => {
    const { exit, npmMajor, run } = await update(args, NPM_ROOT, 11)
    expect(exit).toBe(code)
    expect(npmMajor).not.toHaveBeenCalled()
    expect(run).not.toHaveBeenCalled()
  })

  test("#given npm that never answers #when its version is probed #then the probe is bounded and reports 0", () => {
    const exec = mock((_file: string, _args: string[], options: { timeout?: number }) => {
      throw Object.assign(new Error("spawnSync npm ETIMEDOUT"), { code: "ETIMEDOUT", options })
    })
    expect(npmMajorVersion(exec)).toBe(0)
    expect(exec.mock.calls[0]?.[2].timeout).toBe(NPM_PROBE_TIMEOUT_MS)
    expect(NPM_PROBE_TIMEOUT_MS).toBeLessThanOrEqual(10_000)
    expect(npmMajorVersion(() => "11.6.2\n")).toBe(11)
  })
})
