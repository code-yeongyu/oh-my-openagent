import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { spawnSync } from "node:child_process"

// Contract (#16154): what the installer creates has fixed modes whatever the caller's umask. ~/.omo holds keys and
// session state and is owner-only (the engine refuses it when others can write it); the launcher and the directories
// on PATH are 0755. Ubuntu/Debian users with a private group run with umask 002.
const installer = join(import.meta.dir, "..", "scripts", "install.sh")
const bash = ["/bin/bash", "/usr/bin/bash"].find(existsSync) ?? "/bin/bash"
const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function fixture(): { root: string; home: string; build: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "omo-installer-modes-")))
  roots.push(root)
  const home = join(root, "home")
  mkdirSync(home, { mode: 0o750 })
  chmodSync(home, 0o750)
  const build = join(root, "build", "omo")
  mkdirSync(dirname(build), { recursive: true })
  writeFileSync(build, "#!/bin/sh\necho 'omo 5.1.90'\n")
  chmodSync(build, 0o775)
  return { root, home, build }
}

// main() under the given umask, with the network steps replaced by the local build; everything after runs for real.
function install(f: { root: string; home: string; build: string }, umask: string, env: Record<string, string> = {}) {
  const build = JSON.stringify(f.build)
  const body = [
    `source ${JSON.stringify(installer)}`,
    "detect_asset() { echo omo-test; }",
    "resolve_version() { echo 5.1.90; }",
    `download() { if [ "$2" = SHA256SUMS ]; then printf '%s  omo-test\\n' "$(sha256_of ${build})" >"$3"; else cp ${build} "$3"; fi; }`,
    `umask ${umask}`,
    "main 5.1.90",
  ].join("\n")
  return spawnSync(bash, ["-c", body], {
    encoding: "utf8",
    env: { HOME: f.home, SHELL: bash, TMPDIR: f.root, PATH: "/usr/bin:/bin", OMO_NO_MODIFY_PATH: "1", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  })
}

const mode = (path: string): string => (statSync(path).mode & 0o777).toString(8)

describe("install.sh sets explicit modes whatever the umask (#16154)", () => {
  test("a fresh install under umask 002 makes ~/.omo 0700 and the launcher and its directories 0755", () => {
    const f = fixture()

    const result = install(f, "002")

    expect(result.stderr).toContain("omo 5.1.90 is installed")
    expect(result.status).toBe(0)
    expect(mode(join(f.home, ".omo"))).toBe("700")
    expect(mode(join(f.home, ".local"))).toBe("755")
    expect(mode(join(f.home, ".local", "bin"))).toBe("755")
    expect(mode(join(f.home, ".local", "bin", "omo"))).toBe("755")
    expect(mode(join(f.home, ".omo", "install.json"))).toBe("600")
  })

  test("an app-owned install directory under umask 002 is 0755 and its launcher 0755", () => {
    const f = fixture()
    const appDir = join(f.home, ".doribot")
    mkdirSync(appDir, { mode: 0o700 })
    const dir = join(appDir, "omo")

    const result = install(f, "002", { OMO_INSTALL_DIR: dir })

    expect(result.status).toBe(0)
    expect(mode(dir)).toBe("755")
    expect(mode(join(dir, "omo"))).toBe("755")
    expect(mode(join(f.home, ".omo"))).toBe("700")
  })

  test("an existing group-writable ~/.omo is tightened to 0700 and the change is said", () => {
    const f = fixture()
    const omoHome = join(f.home, ".omo")
    mkdirSync(omoHome)
    chmodSync(omoHome, 0o775)

    const result = install(f, "002")

    expect(result.status).toBe(0)
    expect(mode(omoHome)).toBe("700")
    expect(result.stderr).toContain(`tightened ${omoHome} to 0700`)
  })

  test("an existing ~/.omo that others cannot write keeps its mode", () => {
    const f = fixture()
    const omoHome = join(f.home, ".omo")
    mkdirSync(omoHome)
    chmodSync(omoHome, 0o755)

    const result = install(f, "022")

    expect(result.status).toBe(0)
    expect(mode(omoHome)).toBe("755")
    expect(result.stderr).not.toContain("tightened")
  })
})
