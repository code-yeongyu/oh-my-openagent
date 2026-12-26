import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { once } from "node:events"
import { spawn } from "node:child_process"
import { startCompiledAutoUpdate } from "../compiled-auto-update"

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "omo-auto-state-"))
  roots.push(root)
  // The launcher is inside its own home, as the installer puts it.
  return { root, launcher: join(root, "omo"), env: { HOME: root, USERPROFILE: root, OMO_CODING_AGENT_DIR: root } }
}

/** Starts the same launcher once per home, in order, and returns the homes whose start ran the updater. */
async function startsThatUpdate(input: {
  launcher: string
  accountHome: string
  homes: string[]
  agentDirs?: string[]
}) {
  const updated: string[] = []
  for (const [index, home] of input.homes.entries()) {
    await startCompiledAutoUpdate({
      args: [],
      interactive: true,
      release: true,
      launcher: input.launcher,
      recordHome: () => input.accountHome,
      env: {
        HOME: home,
        USERPROFILE: home,
        OMO_CODING_AGENT_DIR: input.agentDirs?.[index] ?? join(home, ".omo", "agent"),
      },
      update: async () => {
        updated.push(home)
        return { output: "omo 1.0.0 is the newest stable release", exitCode: 0 }
      },
      report: (line) => {
        throw new Error(line)
      },
    })
  }
  return updated
}

describe("which install a startup update may write to (#17679)", () => {
  async function homes() {
    const { root } = await fixture()
    const [real, scratch, opt] = ["real", "scratch", "opt"].map((name) => join(root, name))
    for (const directory of [real, scratch, opt]) await mkdir(directory, { recursive: true })
    return { real, scratch, opt }
  }

  test("#given the launcher of the real home #when it starts from a scratch home #then it is not updated", async () => {
    const { real, scratch } = await homes()
    const launcher = join(real, "omo")
    expect(await startsThatUpdate({ launcher, accountHome: real, homes: [scratch, real, real, scratch] })).toEqual([
      real,
    ])
  })

  test("#given a launcher installed into the scratch home #when it starts there #then it is updated", async () => {
    const { real, scratch } = await homes()
    const launcher = join(scratch, "omo")
    expect(await startsThatUpdate({ launcher, accountHome: real, homes: [scratch, scratch] })).toEqual([scratch])
  })

  test("#given a launcher outside every home #when the user's own home starts it #then it is updated once, whichever agent directory is used", async () => {
    const { real, scratch, opt } = await homes()
    const launcher = join(opt, "omo")
    const agentDirs = [join(real, "agent-a"), join(real, "agent-b"), join(scratch, "agent")]
    expect(await startsThatUpdate({ launcher, accountHome: real, homes: [real, real, scratch], agentDirs })).toEqual([
      real,
    ])
  })
})

describe("standalone startup updates", () => {
  const release = { output: "omo updated 1.0.0 -> 1.0.1", exitCode: 0 }

  test("#given an interactive release launch #then the shared updater runs asynchronously and reports its result", async () => {
    const f = await fixture()
    const lines: string[] = []
    let updates = 0
    const completion = startCompiledAutoUpdate({
      args: [],
      interactive: true,
      release: true,
      launcher: f.launcher,
      env: f.env,
      update: async () => {
        updates += 1
        return release
      },
      report: (line) => lines.push(line),
    })
    expect(completion).toBeInstanceOf(Promise)
    await completion
    expect(updates).toBe(1)
    expect(lines).toEqual([release.output])
  })

  for (const overrides of [
    { interactive: false },
    { release: false },
    { launcher: undefined },
    { args: ["--mode", "rpc"] },
    { args: ["host", "ensure"] },
    { args: ["update"] },
    { args: ["--print", "hello"] },
    { args: ["--version"] },
    { env: { OMO_OFFLINE: "1" } },
    { env: { SENPI_OFFLINE: "1" } },
    { env: { OMO_SKIP_VERSION_CHECK: "1" } },
    { env: { SENPI_SKIP_VERSION_CHECK: "1" } },
  ]) {
    test(`#given excluded startup ${JSON.stringify(overrides)} #then no download or install starts`, async () => {
      let updates = 0
      await startCompiledAutoUpdate({
        args: [],
        interactive: true,
        release: true,
        launcher: "/install/omo",
        env: {},
        update: async () => {
          updates += 1
          return release
        },
        report: () => {},
        ...overrides,
      })
      expect(updates).toBe(0)
    })
  }

  test("#given an update refusal #then startup survives and the reason is reported", async () => {
    const f = await fixture()
    const lines: string[] = []
    await startCompiledAutoUpdate({
      args: [],
      interactive: true,
      release: true,
      launcher: f.launcher,
      env: f.env,
      update: async () => ({ output: "omo update: directory_not_writable", exitCode: 1 }),
      report: (line) => lines.push(line),
    })
    expect(lines).toEqual(["omo update: directory_not_writable"])
  })

  test("#given repeated concurrent launches on one day #then only one release check starts", async () => {
    const f = await fixture()
    let updates = 0
    const options = {
      args: [],
      interactive: true,
      release: true,
      launcher: f.launcher,
      env: f.env,
      update: async () => {
        updates += 1
        return release
      },
      report: () => {},
    }
    await Promise.all([0, 1, 2, 3].map(() => startCompiledAutoUpdate(options)))
    await startCompiledAutoUpdate(options)
    expect(updates).toBe(1)
  })

  test("#given the next daily interval #then checking resumes and older scheduling markers are pruned", async () => {
    const f = await fixture()
    let updates = 0
    const options = {
      args: [],
      interactive: true,
      release: true,
      launcher: f.launcher,
      env: f.env,
      update: async () => {
        updates += 1
        return release
      },
      report: () => {},
    }
    await startCompiledAutoUpdate(options)
    const clock = spyOn(Date, "now").mockReturnValue(Date.now() + 24 * 60 * 60_000)
    try {
      await startCompiledAutoUpdate(options)
      expect(updates).toBe(2)
      expect(await readdir(join(f.root, "auto-update-checks"))).toHaveLength(1)
      expect((await readdir(f.root)).filter((name) => name.startsWith(".omo-auto-update-"))).toHaveLength(1)
    } finally {
      clock.mockRestore()
    }
  })

  test.skipIf(process.platform === "win32")(
    "#given the default detached updater fails #then diagnostics go to the local log and stderr remains empty",
    async () => {
      const f = await fixture()
      const launcher = join(f.root, "omo")
      await writeFile(launcher, "#!/bin/sh\nexit 7\n", { mode: 0o755 })
      const source = `
      import { startCompiledAutoUpdate } from ${JSON.stringify(new URL("../compiled-auto-update.ts", import.meta.url).href)};
      const anchor = setInterval(() => {}, 1000);
      try {
        await startCompiledAutoUpdate({
          args: [], interactive: true, release: true, launcher: process.env.TEST_LAUNCHER,
          env: { HOME: process.env.TEST_AGENT_DIR, OMO_CODING_AGENT_DIR: process.env.TEST_AGENT_DIR },
        });
      } finally { clearInterval(anchor); }
    `
      const child = Bun.spawn([process.execPath, "-e", source], {
        env: { ...process.env, TEST_LAUNCHER: launcher, TEST_AGENT_DIR: f.root },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      })
      const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()])
      expect({ code, stderr }).toEqual({ code: 0, stderr: "" })
      expect(await readFile(join(f.root, "auto-update.log"), "utf8")).toContain("updater exited 7")
    },
  )

  test.skipIf(process.platform === "win32")(
    "#given default startup updating #then a separate installed launcher receives update without inherited Bun CLI mode",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "omo-auto-update-"))
      const launcher = join(root, "omo")
      const marker = join(root, "called")
      try {
        await writeFile(launcher, `#!/bin/sh\nprintf '%s:%s' "$1" "\${BUN_BE_BUN-unset}" > "$MARKER"\n`, {
          mode: 0o755,
        })
        // A referenced handle represents the live interactive session while its unref'd updater runs.
        const anchor = spawn(process.execPath, ["-e", "process.stdin.resume()"], {
          env: process.env,
          stdio: ["pipe", "ignore", "ignore"],
        })
        try {
          await startCompiledAutoUpdate({
            args: [],
            interactive: true,
            release: true,
            launcher,
            env: {
              ...process.env,
              HOME: root,
              MARKER: marker,
              BUN_BE_BUN: "1",
              OMO_CODING_AGENT_DIR: join(root, "agent"),
            },
            report: (line) => {
              throw new Error(line)
            },
          })
          expect(await readFile(marker, "utf8")).toBe("update:unset")
        } finally {
          anchor.stdin?.end()
          await once(anchor, "exit")
        }
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
  )
})
