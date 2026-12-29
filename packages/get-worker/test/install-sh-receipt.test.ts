import { afterEach, describe, expect, test } from "bun:test"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { spawnSync } from "node:child_process"

// Contract (docs/reference/omo-install-contract.md): the installer's receipt is what a client reads to learn
// where the launcher is and what runs there. One receipt belongs to one install (beside its launcher), a copy in
// ~/.omo records the most recent run, and both are JSON whatever the paths contain.
const installer = join(import.meta.dir, "..", "scripts", "install.sh")
const bash = ["/bin/bash", "/usr/bin/bash"].find(existsSync) ?? "/bin/bash"
const SIDECAR = ".omo-install.json"
const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function home(): { root: string; home: string; homeReceipt: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "omo-installer-receipt-")))
  roots.push(root)
  const dir = join(root, "home")
  mkdirSync(dir)
  return { root, home: dir, homeReceipt: join(dir, ".omo", "install.json") }
}

/** Runs installer functions the way the other installer tests do: sourced, with the home and PATH given. */
function run(env: { HOME: string; PATH?: string }, body: string, ...args: string[]) {
  // $0 must not be the installer itself, or its wrapper takes the run for a real install.
  return spawnSync(bash, ["-c", `source ${JSON.stringify(installer)}\n${body}`, "installer-test", ...args], {
    encoding: "utf8",
    env: { PATH: "/usr/bin:/bin", ...env },
  })
}

function launcherAt(path: string, says: string): string {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `#!/bin/sh\necho '${says}'\n`)
  chmodSync(path, 0o755)
  return path
}

const parsed = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"))

describe("install.sh receipt", () => {
  test("an install writes the same record beside its launcher and in ~/.omo", () => {
    const f = home()
    const launcher = launcherAt(join(f.home, ".local", "bin", "omo"), "omo 5.2.0-beta.3")
    const profile = join(f.home, ".bashrc")

    const result = run({ HOME: f.home }, 'write_receipt beta 5.2.0-beta.3 omo-linux-x64 "$1" "$2"', launcher, profile)

    expect(result.stderr).toBe("")
    expect(result.status).toBe(0)
    const sidecar = join(dirname(launcher), SIDECAR)
    expect(parsed(sidecar)).toEqual({
      schema: 1,
      method: "standalone",
      channel: "beta",
      version: "5.2.0-beta.3",
      asset: "omo-linux-x64",
      binPath: launcher,
      profileEdits: [profile],
      installedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/),
    })
    expect(readFileSync(f.homeReceipt, "utf8")).toBe(readFileSync(sidecar, "utf8"))
  })

  test("a launcher path with characters JSON escapes is recorded exactly, and no profile edit is an empty list", () => {
    const f = home()
    const launcher = launcherAt(join(f.root, 'my "app" \\ dir\t&\nné한', "omo"), "omo 5.1.92")

    const result = run({ HOME: f.home }, 'write_receipt latest 5.1.92 omo-linux-x64 "$1" ""', launcher)

    expect(result.stderr).toBe("")
    expect(result.status).toBe(0)
    for (const receipt of [join(dirname(launcher), SIDECAR), f.homeReceipt]) {
      expect(parsed(receipt)).toMatchObject({ binPath: launcher, profileEdits: [] })
    }
  })

  test("an install into another directory leaves the first install's receipt byte for byte", () => {
    const f = home()
    const owners = launcherAt(join(f.home, ".local", "bin", "omo"), "omo 5.1.90")
    const apps = launcherAt(join(f.home, "apps", "acme", "omo"), "omo 5.1.92")
    const write = 'write_receipt latest "$2" omo-linux-x64 "$1" ""'
    expect(run({ HOME: f.home }, write, owners, "5.1.90").status).toBe(0)
    const ownersReceipt = readFileSync(join(dirname(owners), SIDECAR), "utf8")

    const result = run({ HOME: f.home }, write, apps, "5.1.92")

    expect(result.status).toBe(0)
    expect(readFileSync(join(dirname(owners), SIDECAR), "utf8")).toBe(ownersReceipt)
    expect(parsed(join(dirname(apps), SIDECAR))).toMatchObject({ binPath: apps, version: "5.1.92" })
    // ~/.omo records the most recent installer run.
    expect(parsed(f.homeReceipt)).toMatchObject({ binPath: apps, version: "5.1.92" })
  })

  test("an earlier standalone install whose path needs escaping is still the one its receipt permits removing", () => {
    const f = home()
    const earlier = launcherAt(join(f.root, 'old "bin" \\ dir', "omo"), "omo 3.0.0")
    const neighbor = join(dirname(earlier), "keep")
    writeFileSync(neighbor, "keep\n")
    const current = launcherAt(join(f.root, "new-bin", "omo"), "omo 5.0.0")
    const work = join(f.root, "work")
    mkdirSync(work)
    const env = { HOME: f.home, PATH: `${dirname(current)}:${dirname(earlier)}:/usr/bin:/bin` }
    expect(run(env, 'write_receipt latest 3.0.0 omo-linux-x64 "$1" ""', earlier).status).toBe(0)

    const result = run(env, 'report_other_installs "$1" 1 "$2"', current, work)

    expect(result.status).toBe(0)
    expect(existsSync(earlier)).toBe(false)
    expect(readFileSync(neighbor, "utf8")).toBe("keep\n")
    expect(readFileSync(current, "utf8")).toContain("omo 5.0.0")
  })
})
