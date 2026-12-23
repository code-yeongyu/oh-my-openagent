import { afterEach, describe, expect, test } from "bun:test"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, relative } from "node:path"
import { spawnSync } from "node:child_process"

// Contract: after install.sh runs, `omo` in a NEW terminal resolves to the launcher it installed, even when the
// shell profile prepends an older omo (a bun-global omo-ai) after the installer's PATH block (#15894).
const installer = join(import.meta.dir, "..", "scripts", "install.sh")
const bash = ["/bin/bash", "/usr/bin/bash"].find(existsSync) ?? "/bin/bash"
const roots: string[] = []
const BEGIN = "# >>> omo installer >>>"
const END = "# <<< omo installer <<<"

type Fixture = {
  root: string
  home: string
  launcher: string
  bunOmo: string
  bunPackage: string
  build: string
  env: Record<string, string>
}

function file(path: string, content: string, executable = false): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
  if (executable) chmodSync(path, 0o755)
}

function fixture(): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "omo-installer-path-")))
  roots.push(root)
  const home = join(root, "home")
  const bunPackage = join(home, ".bun", "install", "global", "node_modules", "omo-ai")
  file(join(bunPackage, "package.json"), JSON.stringify({ name: "omo-ai", version: "5.1.88", bin: { omo: "bin/omo" } }))
  file(join(bunPackage, "bin", "omo"), "#!/bin/sh\necho 'omo 5.1.88'\n", true)
  const bunOmo = join(home, ".bun", "bin", "omo")
  mkdirSync(dirname(bunOmo), { recursive: true })
  symlinkSync(relative(dirname(bunOmo), join(bunPackage, "bin", "omo")), bunOmo)
  const tools = join(root, "tools")
  file(
    join(tools, "bun"),
    '#!/bin/sh\nrm -rf "$BUN_INSTALL/install/global/node_modules/omo-ai"\nrm -f "$BUN_INSTALL/bin/omo"\n',
    true,
  )
  const build = join(root, "build", "omo")
  file(build, "#!/bin/sh\necho 'omo 5.1.90'\n", true)
  // An earlier install wrote its block; the bun setup appended afterwards prepends ~/.bun/bin after it.
  file(
    join(home, ".bashrc"),
    `${BEGIN}\nexport PATH="$HOME/.local/bin:$PATH"\n${END}\nexport BUN_INSTALL="$HOME/.bun"\nexport PATH="$BUN_INSTALL/bin:$PATH"\n`,
  )
  const launcher = join(home, ".local", "bin", "omo")
  return {
    root,
    home,
    launcher,
    bunOmo,
    bunPackage,
    build,
    // The calling process (like the desktop app) already has ~/.local/bin on PATH.
    env: { HOME: home, SHELL: bash, TMPDIR: root, PATH: `${dirname(launcher)}:${tools}:/usr/bin:/bin` },
  }
}

// main() with the network steps replaced by the local build; everything after the download runs for real.
function install(f: Fixture, args = "", extraEnv: Record<string, string> = {}) {
  const build = JSON.stringify(f.build)
  const body = [
    `source ${JSON.stringify(installer)}`,
    "detect_asset() { echo omo-test; }",
    "resolve_version() { echo 5.1.90; }",
    `download() { if [ "$2" = SHA256SUMS ]; then printf '%s  omo-test\\n' "$(sha256_of ${build})" >"$3"; else cp ${build} "$3"; fi; }`,
    `main ${args}`,
  ].join("\n")
  return spawnSync(bash, ["-c", body], {
    encoding: "utf8",
    env: { ...f.env, ...extraEnv },
    stdio: ["ignore", "pipe", "pipe"],
  })
}

function newTerminalOmo(f: Fixture): string {
  const result = spawnSync(bash, ["-ic", "command -v omo"], {
    encoding: "utf8",
    env: { HOME: f.home, PATH: "/usr/bin:/bin" },
    stdio: ["ignore", "pipe", "pipe"],
  })
  return result.stdout.trim().split("\n").at(-1) ?? ""
}

function blockCount(profile: string): number {
  return profile.split("\n").filter((line) => line === BEGIN).length
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe("install.sh puts its PATH block last so a new terminal runs the installed omo", () => {
  test.each([
    ["missing end", BEGIN],
    ["edited end", `${BEGIN}\n${END} `],
    ["nested blocks", `${BEGIN}\nexport KEEP=1\n${BEGIN}\n${END}\n${END}`],
    ["stray end", END],
  ])("preserves the entire profile and reports no edit for %s", (_case, markers) => {
    // given
    const home = mkdtempSync(join(tmpdir(), "omo-installer-profile-"))
    roots.push(home)
    const profile = join(home, ".zshrc")
    const before = `export BEFORE=1\n${markers}\nexport AFTER=1\n`
    file(profile, before)

    // when
    const script = 'export HOME="$PWD" ZDOTDIR="$PWD" TMPDIR="$PWD" SHELL=/bin/zsh; source "$1"; ensure_path /new/bin'
    const result = spawnSync("bash", ["-c", script, "test", installer.replaceAll("\\", "/")], {
      cwd: home,
      encoding: "utf8",
      env: { PATH: process.env.PATH },
    })

    // then
    expect(result.status).toBe(0)
    expect(readFileSync(profile, "utf8")).toBe(before)
    expect(result.stdout).toBe("")
    expect(result.stderr).toContain(".zshrc")
    expect(readdirSync(home)).toEqual([".zshrc"])
  })

  test("a same-build rerun moves an earlier top block below a later bun prepend, once", () => {
    const f = fixture()
    file(f.launcher, readFileSync(f.build, "utf8"), true)
    expect(newTerminalOmo(f)).toBe(f.bunOmo)

    const first = install(f)
    expect(first.status).toBe(0)
    expect(first.stderr).toContain("is already installed")
    const profile = readFileSync(join(f.home, ".bashrc"), "utf8")
    expect(blockCount(profile)).toBe(1)
    expect(profile.trimEnd().split("\n").slice(-3)).toEqual([BEGIN, `export PATH="${dirname(f.launcher)}:$PATH"`, END])
    expect(newTerminalOmo(f)).toBe(f.launcher)

    expect(install(f).status).toBe(0)
    expect(readFileSync(join(f.home, ".bashrc"), "utf8")).toBe(profile)
  })

  test("--remove-other-installs without a TTY removes only the verified bun omo-ai package and exits 0", () => {
    const f = fixture()
    const result = install(f, "--remove-other-installs")

    expect(result.status).toBe(0)
    expect(result.stderr).toContain(`Removed the other omo install at ${f.bunOmo}.`)
    expect(existsSync(f.bunPackage)).toBe(false)
    expect(existsSync(f.launcher)).toBe(true)
    expect(newTerminalOmo(f)).toBe(f.launcher)
  })

  test("with OMO_NO_MODIFY_PATH=1 the profile is untouched and the shadowing omo is named", () => {
    const f = fixture()
    const before = readFileSync(join(f.home, ".bashrc"), "utf8")
    const result = install(f, "", { OMO_NO_MODIFY_PATH: "1" })

    expect(result.status).toBe(0)
    expect(readFileSync(join(f.home, ".bashrc"), "utf8")).toBe(before)
    expect(result.stderr).toContain(`Warning: omo in a new terminal still runs ${f.bunOmo}, not ${f.launcher}.`)
    expect(result.stderr).toContain("--remove-other-installs")
    expect(existsSync(f.bunPackage)).toBe(true)
  })

  test("fish keeps one block in conf.d/omo.fish that moves the directory to the front", () => {
    const f = fixture()
    const conf = join(f.home, ".config", "fish", "conf.d", "omo.fish")
    file(conf, `${BEGIN}\nfish_add_path -g "${dirname(f.launcher)}"\n${END}\n`)
    const run = () =>
      spawnSync(
        bash,
        ["-c", `source ${JSON.stringify(installer)}\nensure_path ${JSON.stringify(dirname(f.launcher))}`],
        {
          encoding: "utf8",
          env: { ...f.env, SHELL: "/nonexistent/fish" },
        },
      )

    expect(run().stdout.trim()).toBe(conf)
    expect(run().status).toBe(0)
    expect(readFileSync(conf, "utf8")).toBe(`${BEGIN}\nfish_add_path -gm "${dirname(f.launcher)}"\n${END}\n`)
  })
})
