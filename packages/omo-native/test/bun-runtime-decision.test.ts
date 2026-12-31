import { describe, expect, test } from "bun:test"
import { posix } from "node:path"
import { ownRuntimeArgs } from "../bin/lib/own-runtime.js"
import { bunTooOldMessage, maybeReexecUnderBun, resolveBunReexec } from "../bin/lib/bun-runtime.js"

const POSIX_HOME = "/home/dev"
/** An npm global install of the launcher, outside the bun global tree. */
const plainScript = "/usr/local/lib/node_modules/omo-ai/bin/omo.js"

/** Injected everywhere so no assertion touches the host filesystem; see bun-runtime.test.ts. */
const identityRealpath = (path: string): string => path

function existsOnly(...present: string[]): (path: string) => boolean {
  const set = new Set(present)
  return (path) => set.has(path)
}

function bunTreePackage(bunRoot: string): string {
  return [bunRoot, "install", "global", "node_modules", "omo-ai", "bin", "omo.js"].join("/")
}

describe("bun runtime re-exec decision", () => {
  describe("#given the re-exec decision table", () => {
    const bunPath = posix.join(POSIX_HOME, ".bun", "bin", "bun")
    const treeScript = bunTreePackage(posix.join(POSIX_HOME, ".bun"))

    function decide(
      overrides: {
        scriptPath?: string
        env?: Record<string, string | undefined>
        versions?: Record<string, string | undefined>
        exists?: (path: string) => boolean
        bunVersion?: (bunPath: string) => Promise<string | undefined>
      } = {},
    ) {
      return resolveBunReexec({
        scriptPath: overrides.scriptPath ?? plainScript,
        env: overrides.env ?? {},
        versions: overrides.versions ?? {},
        homedir: () => POSIX_HOME,
        platform: "linux",
        exists: overrides.exists ?? existsOnly(bunPath),
        realpath: identityRealpath,
        bunVersion: overrides.bunVersion ?? (async () => "1.4.0"),
      })
    }

    describe("#when the process already runs on bun", () => {
      test("#then it stays, so a re-exec can never loop", async () => {
        // given / when
        const decision = await decide({ versions: { bun: "1.4.0" }, env: { OMO_RUNTIME: "bun" } })
        // then
        expect(decision).toEqual({ reexec: false })
      })
    })

    describe("#when OMO_RUNTIME pins node", () => {
      test("#then it stays although a current bun is installed", async () => {
        // given / when
        const decision = await decide({ env: { OMO_RUNTIME: "node" } })
        // then
        expect(decision).toEqual({ reexec: false })
      })

      test("#then it stays even inside the bun global tree", async () => {
        // given / when
        const decision = await decide({ scriptPath: treeScript, env: { OMO_RUNTIME: "node" } })
        // then
        expect(decision).toEqual({ reexec: false })
      })
    })

    describe("#when no bun binary exists anywhere", () => {
      test("#then it stays on node without probing anything", async () => {
        // given
        let probed = 0
        // when
        const decision = await decide({
          exists: () => false,
          bunVersion: async () => {
            probed += 1
            return "1.4.0"
          },
        })
        // then
        expect(decision).toEqual({ reexec: false })
        expect(probed).toBe(0)
      })
    })

    describe("#when a bun binary is reachable from any install", () => {
      test("#then an npm global install re-execs under a bun that meets the floor", async () => {
        // given / when
        const decision = await decide({ scriptPath: plainScript })
        // then
        expect(decision).toEqual({ reexec: true, bunPath })
      })

      test("#then the probe is asked about the binary that was discovered", async () => {
        // given
        const asked: string[] = []
        // when
        const decision = await decide({
          bunVersion: async (path) => {
            asked.push(path)
            return "1.4.0"
          },
        })
        // then
        expect(decision).toEqual({ reexec: true, bunPath })
        expect(asked).toEqual([bunPath])
      })

      test("#then a bun older than the floor leaves the process on node", async () => {
        // given / when
        const decision = await decide({ bunVersion: async () => "1.3.9" })
        // then
        expect(decision).toEqual({ reexec: false })
      })

      test("#then a bun that cannot report its version leaves the process on node", async () => {
        // given / when
        const decision = await decide({ bunVersion: async () => undefined })
        // then
        expect(decision).toEqual({ reexec: false })
      })

      test("#then a PATH-only bun is enough", async () => {
        // given
        const onPath = "/usr/local/bin/bun"
        // when
        const decision = await decide({ env: { PATH: "/usr/local/bin" }, exists: existsOnly(onPath) })
        // then
        expect(decision).toEqual({ reexec: true, bunPath: onPath })
      })
    })

    describe("#when OMO_RUNTIME asks for bun", () => {
      test("#then a bun that meets the floor re-execs", async () => {
        // given / when
        const decision = await decide({ env: { OMO_RUNTIME: "bun" } })
        // then
        expect(decision).toEqual({ reexec: true, bunPath })
      })

      test("#then an older bun is refused with the upgrade message instead of silently using node (#9563)", async () => {
        // given / when
        const decision = await decide({ env: { OMO_RUNTIME: "bun" }, bunVersion: async () => "1.3.14" })
        // then
        expect(decision).toEqual({ reexec: false, refuse: "OmO needs Bun >= 1.4.0 (found 1.3.14); run `bun upgrade`" })
      })

      test("#then a missing bun binary leaves the process on node", async () => {
        // given / when
        const decision = await decide({ env: { OMO_RUNTIME: "bun" }, exists: () => false })
        // then
        expect(decision).toEqual({ reexec: false })
      })
    })

    describe("#when the script is installed in the bun global tree", () => {
      test("#then it re-execs under the bun that installed it when that bun meets the floor", async () => {
        // given / when
        const decision = await decide({ scriptPath: treeScript })
        // then
        expect(decision).toEqual({ reexec: true, bunPath })
      })

      test("#then a bun 1.3 that installed it is refused with the upgrade message (#9563)", async () => {
        // given / when
        const decision = await decide({ scriptPath: treeScript, bunVersion: async () => "1.3.14" })
        // then
        expect(decision).toEqual({ reexec: false, refuse: "OmO needs Bun >= 1.4.0 (found 1.3.14); run `bun upgrade`" })
      })

      test("#then a relocated BUN_INSTALL tree is honored", async () => {
        // given
        const relocated = "/opt/bunroot"
        const relocatedBun = posix.join(relocated, "bin", "bun")
        // when
        const decision = await decide({
          scriptPath: bunTreePackage(relocated),
          env: { BUN_INSTALL: relocated },
          exists: existsOnly(relocatedBun),
        })
        // then
        expect(decision).toEqual({ reexec: true, bunPath: relocatedBun })
      })

      test("#then a tree without any bun binary stays on node", async () => {
        // given / when
        const decision = await decide({ scriptPath: treeScript, exists: () => false })
        // then
        expect(decision).toEqual({ reexec: false })
      })
    })
  })

  describe("#given the executing re-exec entry point", () => {
    const bunPath = posix.join(POSIX_HOME, ".bun", "bin", "bun")
    const treeScript = bunTreePackage(posix.join(POSIX_HOME, ".bun"))

    test("replaces the POSIX launcher with exact argv[0] and environment", async () => {
      // given
      const env = { OMO_RUNTIME: "bun", PRESERVED: "fixture-value" }
      const execs: unknown[][] = []
      const spawns: unknown[][] = []
      const propagated: unknown[] = []
      // when
      const consumed = await maybeReexecUnderBun({
        scriptPath: treeScript,
        argv: ["node", treeScript, "say", "hi"],
        env,
        versions: {},
        homedir: () => POSIX_HOME,
        platform: "linux",
        exists: existsOnly(bunPath),
        realpath: identityRealpath,
        bunVersion: async () => "1.4.0",
        execve: (...args: unknown[]) => {
          execs.push(args)
        },
        spawn: (...args: unknown[]) => {
          spawns.push(args)
          return { status: 37, signal: null }
        },
        propagate: (result: unknown) => {
          propagated.push(result)
        },
      })
      // then
      expect(consumed).toBe(true)
      expect(execs.map(([file, argv]) => [file, argv])).toEqual([
        [bunPath, [bunPath, ...ownRuntimeArgs(true), treeScript, "say", "hi"]],
      ])
      // input.env controls runtime discovery; the existing runChild path inherits process.env.
      expect(execs[0]?.[2] === process.env).toBe(true)
      expect(spawns).toEqual([])
      expect(propagated).toEqual([])
    })

    for (const mode of ["throw", "absent", "win32"] as const) {
      test(`keeps async fallback arguments, environment and exit status for ${mode}`, async () => {
        // given
        const env = { OMO_RUNTIME: "bun", PRESERVED: "fallback-value", BUN_INSTALL: POSIX_HOME }
        const calls: unknown[][] = []
        const propagated: unknown[] = []
        let execs = 0
        // when
        const consumed = await maybeReexecUnderBun({
          scriptPath: treeScript,
          argv: ["node", treeScript, "say", "hi"],
          env,
          versions: {},
          homedir: () => POSIX_HOME,
          platform: mode === "win32" ? "win32" : "linux",
          exists: () => true,
          realpath: identityRealpath,
          bunVersion: async () => "1.4.0",
          execve:
            mode === "absent"
              ? null
              : () => {
                  execs += 1
                  throw new Error("injected unavailable")
                },
          spawn: (...args: unknown[]) => {
            calls.push(args)
            return { status: 37, signal: null }
          },
          propagate: (result: unknown) => {
            propagated.push(result)
          },
        })
        // then
        expect(consumed).toBe(true)
        expect(execs).toBe(mode === "throw" ? 1 : 0)
        expect(calls).toHaveLength(1)
        expect(calls[0]?.[1]).toEqual([...ownRuntimeArgs(true), treeScript, "say", "hi"])
        expect(calls[0]?.[2]).toEqual({ stdio: "inherit", windowsHide: true })
        expect(propagated).toEqual([{ status: 37, signal: null }])
      })
    }

    test("#then the script and its arguments are handed to bun with inherited stdio", async () => {
      // given
      const calls: Array<{ command: string; args: string[]; options: Record<string, unknown> }> = []
      const propagated: Array<Record<string, unknown>> = []
      // when
      const consumed = await maybeReexecUnderBun({
        scriptPath: treeScript,
        argv: ["node", treeScript, "say", "hi"],
        env: {},
        versions: {},
        homedir: () => POSIX_HOME,
        platform: "linux",
        execve: null,
        exists: existsOnly(bunPath),
        realpath: identityRealpath,
        bunVersion: async () => "1.4.0",
        spawn: (command: string, args: string[], options: Record<string, unknown>) => {
          calls.push({ command, args, options })
          return { status: 0, signal: null }
        },
        propagate: (result: Record<string, unknown>) => {
          propagated.push(result)
        },
      })
      // then
      expect(consumed).toBe(true)
      expect(calls).toHaveLength(1)
      expect(calls[0]?.command).toBe(bunPath)
      expect(calls[0]?.args).toEqual([...ownRuntimeArgs(true), treeScript, "say", "hi"])
      expect(calls[0]?.options).toMatchObject({ stdio: "inherit", windowsHide: true })
      expect(propagated).toEqual([{ status: 0, signal: null }])
    })

    test("#then a stay decision spawns nothing and lets the caller continue", async () => {
      // given
      let spawned = 0
      // when
      const consumed = await maybeReexecUnderBun({
        scriptPath: treeScript,
        argv: ["node", treeScript, "say", "hi"],
        env: { OMO_RUNTIME: "node" },
        versions: {},
        homedir: () => POSIX_HOME,
        platform: "linux",
        exists: existsOnly(bunPath),
        realpath: identityRealpath,
        spawn: () => {
          spawned += 1
          return { status: 0, signal: null }
        },
        propagate: () => {},
      })
      // then
      expect(consumed).toBe(false)
      expect(spawned).toBe(0)
    })

    test("#then a bun process already running never re-execs itself", async () => {
      // given
      let spawned = 0
      // when
      const consumed = await maybeReexecUnderBun({
        scriptPath: treeScript,
        argv: ["bun", treeScript],
        env: {},
        versions: { bun: "1.4.0" },
        homedir: () => POSIX_HOME,
        platform: "linux",
        exists: existsOnly(bunPath),
        realpath: identityRealpath,
        spawn: () => {
          spawned += 1
          return { status: 0, signal: null }
        },
        propagate: () => {},
      })
      // then
      expect(consumed).toBe(false)
      expect(spawned).toBe(0)
    })
  })

  describe("#given the process already runs on an older bun (#9563)", () => {
    const bunPath = posix.join(POSIX_HOME, ".bun", "bin", "bun")
    const treeScript = bunTreePackage(posix.join(POSIX_HOME, ".bun"))
    const nodePath = "/usr/local/bin/node"

    function run(overrides: {
      scriptPath?: string
      env?: Record<string, string | undefined>
      exists?: (path: string) => boolean
      realpath?: (path: string) => string
    }) {
      const execs: unknown[][] = []
      const consumed = maybeReexecUnderBun({
        scriptPath: overrides.scriptPath ?? plainScript,
        argv: ["bun", overrides.scriptPath ?? plainScript, "say", "hi"],
        env: overrides.env ?? { PATH: "/usr/local/bin" },
        versions: { bun: "1.3.14" },
        execPath: bunPath,
        homedir: () => POSIX_HOME,
        platform: "linux",
        exists: overrides.exists ?? existsOnly(bunPath, nodePath),
        realpath: overrides.realpath ?? identityRealpath,
        execve: (...args: unknown[]) => {
          execs.push(args)
        },
        spawn: () => {
          throw new Error("the POSIX path must replace the process")
        },
        propagate: () => {},
      })
      return { consumed, execs }
    }

    test("#when omo was installed with bun add -g #then it fails with the upgrade message and runs nothing", async () => {
      // given / when
      const { consumed, execs } = run({ scriptPath: treeScript })
      // then
      await expect(consumed).rejects.toThrow("OmO needs Bun >= 1.4.0 (found 1.3.14); run `bun upgrade`")
      expect(execs).toEqual([])
    })

    test("#when nobody chose bun and node is installed #then the launch moves to node, pinned there", async () => {
      // given / when
      const { consumed, execs } = run({})
      // then
      expect(await consumed).toBe(true)
      expect(execs.map(([file, argv]) => [file, argv])).toEqual([[nodePath, [nodePath, plainScript, "say", "hi"]]])
      expect((execs[0]?.[2] as Record<string, string>).OMO_RUNTIME).toBe("node")
    })

    test("#when the only node on PATH is bun's own shim and no real node exists #then it fails with the upgrade message", async () => {
      // given: /usr/local/bin/node resolves to the running bun executable
      const shimRealpath = (path: string): string => (path === nodePath ? bunPath : path)
      // when
      const { consumed, execs } = run({ realpath: shimRealpath })
      // then
      await expect(consumed).rejects.toThrow(bunTooOldMessage("1.3.14"))
      expect(execs).toEqual([])
    })

    test("#when no node exists at all #then it fails with the upgrade message", async () => {
      // given / when
      const { consumed, execs } = run({ exists: existsOnly(bunPath) })
      // then
      await expect(consumed).rejects.toThrow(bunTooOldMessage("1.3.14"))
      expect(execs).toEqual([])
    })

    test("#when a node hand-off already happened and still landed on the old bun #then it fails instead of looping", async () => {
      // given / when
      const { consumed, execs } = run({ env: { PATH: "/usr/local/bin", OMO_RUNTIME: "node" } })
      // then
      await expect(consumed).rejects.toThrow(bunTooOldMessage("1.3.14"))
      expect(execs).toEqual([])
    })
  })
})
