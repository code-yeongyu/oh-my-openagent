/// <reference types="bun-types" />

import { describe, expect, it, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { chmod, lstat, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { linkCachedPluginBins, linkRootRuntimeBin } from "./codex-cache-bins"
import { COMMAND_SHIM_MARKER, windowsCommandShim } from "./codex-cache-command-shim"

const STANDALONE_OMO_BINARY = Buffer.concat([
  Buffer.from([0xcf, 0xfa, 0xed, 0xfe]),
  Buffer.alloc(1024),
  Buffer.from('var RUNTIME_WRAPPER_MARKER = "OMO_GENERATED_RUNTIME_WRAPPER";\n'),
])

async function createRepoFixture(): Promise<{ repoRoot: string; binDir: string; codexHome: string }> {
  const root = mkdtempSync(join(tmpdir(), "omo-codex-cache-bins-"))
  const repoRoot = join(root, "repo")
  await mkdir(join(repoRoot, "dist", "cli"), { recursive: true })
  await writeFile(join(repoRoot, "dist", "cli", "index.js"), "")
  return { repoRoot, binDir: join(root, "bin"), codexHome: join(root, "codex") }
}

describe("linkRootRuntimeBin runtime wrapper parity", () => {
  it("#given posix platform #when writing the canonical runtime wrapper #then uses the new name, marker, and edition exports", async () => {
    // given
    const fixture = await createRepoFixture()

    // when
    const link = await linkRootRuntimeBin({ ...fixture, platform: "linux" })

    // then
    expect(link).not.toBeNull()
    expect(link?.name).toBe("omo-agent-toolkit")
    expect(link?.path).toBe(join(fixture.binDir, "omo-agent-toolkit"))
    const wrapper = await readFile(link?.path ?? "", "utf8")
    expect(wrapper).toContain("OMO_GENERATED_RUNTIME_WRAPPER")
    expect(wrapper).toContain("export OMO_INVOCATION_NAME=omo-agent-toolkit")
    expect(wrapper).toContain("export OMO_EDITION=codex")
    await expect(lstat(join(fixture.binDir, "omo"))).rejects.toThrow()
  })

  test.skipIf(process.platform === "win32")(
    "#given posix platform #when writing the runtime wrapper #then the file is executable",
    async () => {
      const fixture = await createRepoFixture()
      const link = await linkRootRuntimeBin({ ...fixture, platform: "linux" })
      expect(link).not.toBeNull()
      expect((await lstat(link?.path ?? "")).mode & 0o777).toBe(0o755)
    },
  )

  it("#given a marker-bearing legacy omo wrapper #when writing the canonical wrapper #then deletes the legacy wrapper", async () => {
    // given
    const fixture = await createRepoFixture()
    await mkdir(fixture.binDir, { recursive: true })
    await writeFile(join(fixture.binDir, "omo"), "#!/bin/sh\n# OMO_GENERATED_RUNTIME_WRAPPER\n")

    // when
    await linkRootRuntimeBin({ ...fixture, platform: "linux" })

    // then
    await expect(lstat(join(fixture.binDir, "omo"))).rejects.toThrow()
    expect(await readFile(join(fixture.binDir, "omo-agent-toolkit"), "utf8")).toContain("OMO_GENERATED_RUNTIME_WRAPPER")
  })

  it("#given an unmarked user-owned omo #when writing the canonical wrapper twice #then preserves omo byte-identical and remains idempotent", async () => {
    // given
    const fixture = await createRepoFixture()
    const legacyPath = join(fixture.binDir, "omo")
    const canonicalPath = join(fixture.binDir, "omo-agent-toolkit")
    const userContent = Buffer.from("#!/bin/sh\nprintf 'user-owned omo\\n'\n")
    await mkdir(fixture.binDir, { recursive: true })
    await writeFile(legacyPath, userContent)

    // when
    await linkRootRuntimeBin({ ...fixture, platform: "linux" })
    const firstCanonical = await readFile(canonicalPath)
    await linkRootRuntimeBin({ ...fixture, platform: "linux" })

    // then
    expect(await readFile(legacyPath)).toEqual(userContent)
    expect(await readFile(canonicalPath)).toEqual(firstCanonical)
  })

  it("#given win32 platform #when writing the canonical runtime wrapper #then uses the new name and environment exports", async () => {
    // given
    const fixture = await createRepoFixture()

    // when
    const link = await linkRootRuntimeBin({ ...fixture, platform: "win32" })

    // then
    expect(link?.name).toBe("omo-agent-toolkit")
    expect(link?.path).toBe(join(fixture.binDir, "omo-agent-toolkit.cmd"))
    const wrapper = await readFile(link?.path ?? "", "utf8")
    expect(wrapper).toContain("rem OMO_GENERATED_RUNTIME_WRAPPER")
    expect(wrapper).toContain('set "OMO_INVOCATION_NAME=omo-agent-toolkit"')
    expect(wrapper).toContain('set "OMO_EDITION=codex"')
    await expect(lstat(join(fixture.binDir, "omo.cmd"))).rejects.toThrow()
  })

  it("#given posix platform #when writing the omo-agent-toolkit runtime wrapper #then embeds the node fallback chain", async () => {
    // given
    const fixture = await createRepoFixture()

    // when
    const link = await linkRootRuntimeBin({ ...fixture, platform: "linux" })

    // then
    expect(link).not.toBeNull()
    const wrapper = await readFile(link?.path ?? "", "utf8")
    expect(wrapper).toContain("OMO_RUNTIME")
    expect(wrapper).toMatch(/dist[\\/]cli-node[\\/]index\.js/)
    expect(wrapper).toContain("exec node")
    expect(wrapper.indexOf("OMO_RUNTIME")).toBeLessThan(wrapper.indexOf("command -v bun"))
  })

  it("#given posix platform #when bun is absent everywhere #then the wrapper falls back to node before exiting 127", async () => {
    // given
    const fixture = await createRepoFixture()

    // when
    const link = await linkRootRuntimeBin({ ...fixture, platform: "linux" })

    // then
    const wrapper = await readFile(link?.path ?? "", "utf8")
    const bunMissingBranch = wrapper.slice(wrapper.lastIndexOf('if [ -z "$BUN_BINARY" ]'))
    expect(bunMissingBranch).toContain("exec node")
    expect(bunMissingBranch).toContain("OMO_RUNTIME=node")
    expect(bunMissingBranch).toContain("exit 127")
  })

  it("#given win32 platform #when writing the omo runtime wrapper #then embeds the node fallback chain", async () => {
    // given
    const fixture = await createRepoFixture()

    // when
    const link = await linkRootRuntimeBin({ ...fixture, platform: "win32" })

    // then
    expect(link).not.toBeNull()
    const wrapper = await readFile(link?.path ?? "", "utf8")
    expect(wrapper).toContain("OMO_RUNTIME")
    expect(wrapper).toMatch(/dist[\\/]cli-node[\\/]index\.js/)
    expect(wrapper.indexOf("OMO_RUNTIME")).toBeLessThan(wrapper.indexOf("where bun"))
    expect(wrapper).toContain("exit /b 127")
  })

  it("#given win32 platform #when writing the omo runtime wrapper #then discovers Codex bundled Node from config before bare node", async () => {
    // given
    const fixture = await createRepoFixture()

    // when
    const link = await linkRootRuntimeBin({ ...fixture, platform: "win32" })

    // then
    expect(link).not.toBeNull()
    const wrapper = await readFile(link?.path ?? "", "utf8")
    expect(wrapper).toContain(
      'for /f "tokens=1,* delims==" %%A in (\'findstr /R /C:"NODE_REPL_NODE_PATH[ ]*=" "%CODEX_HOME%\\config.toml" 2^>nul\') do (',
    )
    // #11230: delayed expansion stays off, so `!` in the configured Node path or an argument survives.
    expect(wrapper).toContain("setlocal EnableExtensions DisableDelayedExpansion")
    expect(wrapper).not.toContain("EnableDelayedExpansion")
    expect(wrapper).toContain('set "OMO_NODE_BINARY=%OMO_NODE_REPL_NODE_PATH:"=%"')
    expect(wrapper).toContain(`if "%OMO_NODE_BINARY:~0,1%"=="'" set "OMO_NODE_BINARY=%OMO_NODE_BINARY:~1%"`)
    expect(wrapper).toContain('if "%OMO_RUNTIME%"=="node" if defined OMO_NODE_BINARY if exist "')
    expect(wrapper.indexOf("NODE_REPL_NODE_PATH")).toBeLessThan(wrapper.indexOf('if "%OMO_RUNTIME%"=="node"'))
    expect(wrapper).toContain('"%OMO_NODE_BINARY%" "')
    expect(wrapper).not.toContain('  node "')
  })

  const posixOnly = process.platform === "win32" ? test.skip : test
  const windowsOnly = process.platform === "win32" ? test : test.skip
  windowsOnly(
    "#given NODE_REPL_NODE_PATH quoted in config.toml #when cmd runs the generated shim #then it reaches the target",
    async () => {
      // given
      const root = mkdtempSync(join(tmpdir(), "omo-codex-cmd-shim-"))
      const codexHome = join(root, "codex")
      await mkdir(codexHome, { recursive: true })
      await writeFile(
        join(codexHome, "config.toml"),
        `NODE_REPL_NODE_PATH = "${process.execPath.replaceAll("\\", "\\\\")}"\n`,
      )
      const target = join(root, "target.js")
      await writeFile(target, 'console.log("SHIM_REACHED")\n')
      const shim = join(root, "probe.cmd")
      await writeFile(shim, windowsCommandShim(target))

      // when
      const child = Bun.spawn(["cmd.exe", "/d", "/c", shim], {
        env: { ...Bun.env, CODEX_HOME: codexHome },
        stderr: "pipe",
        stdout: "pipe",
      })
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ])

      // then
      expect(stderr).not.toContain("syntax of the command is incorrect")
      expect(stdout).toContain("SHIM_REACHED")
      expect(exitCode).toBe(0)
      await rm(root, { recursive: true, force: true })
    },
  )

  posixOnly(
    "#given posix wrapper target was removed #when running omo #then exits with reinstall guidance",
    async () => {
      // given
      const fixture = await createRepoFixture()
      const link = await linkRootRuntimeBin({ ...fixture, platform: "linux" })
      if (link === null) throw new Error("expected runtime wrapper link")
      await chmod(link.path, 0o755)
      await rm(join(fixture.repoRoot, "dist", "cli", "index.js"))

      // when
      const process = Bun.spawn([link.path], { env: { ...Bun.env, BUN_BINARY: "bun" }, stderr: "pipe", stdout: "pipe" })
      const [stderr, exitCode] = await Promise.all([new Response(process.stderr).text(), process.exited])

      // then
      expect(exitCode).toBe(1)
      expect(stderr).toContain(
        `omo-agent-toolkit: runtime target missing at ${join(fixture.repoRoot, "dist", "cli", "index.js")}`,
      )
      expect(stderr).toContain("reinstall with: npx --yes lazycodex-ai@latest install --no-tui")
    },
  )

  posixOnly("#given ulw-loop command #when running omo wrapper #then preserves the ulw-loop token", async () => {
    // given
    const fixture = await createRepoFixture()
    const link = await linkRootRuntimeBin({ ...fixture, platform: "linux" })
    if (link === null) throw new Error("expected runtime wrapper link")
    await chmod(link.path, 0o755)
    await mkdir(fixture.binDir, { recursive: true })
    const ulwLoopBin = join(fixture.binDir, "omo-ulw-loop")
    await writeFile(ulwLoopBin, "#!/bin/sh\nprintf '%s\\n' \"$*\"\n")
    await chmod(ulwLoopBin, 0o755)

    // when
    const process = Bun.spawn([link.path, "ulw-loop", "help"], { env: { ...Bun.env }, stderr: "pipe", stdout: "pipe" })
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(process.stdout).text(),
      new Response(process.stderr).text(),
      process.exited,
    ])

    // then
    expect(exitCode).toBe(0)
    expect(stderr).toBe("")
    expect(stdout.trim()).toBe("ulw-loop help")
  })

  it("#given win32 wrapper target was removed #when writing omo.cmd #then it contains reinstall guidance before bun exec", async () => {
    // given
    const fixture = await createRepoFixture()

    // when
    const link = await linkRootRuntimeBin({ ...fixture, platform: "win32" })

    // then
    if (link === null) throw new Error("expected runtime wrapper link")
    const wrapper = await readFile(link.path, "utf8")
    const guardIndex = wrapper.indexOf("runtime target missing")
    expect(guardIndex).toBeGreaterThan(-1)
    expect(guardIndex).toBeLessThan(wrapper.indexOf('"%BUN_BINARY%"'))
    expect(wrapper).toContain("reinstall with: npx --yes lazycodex-ai@latest install --no-tui")
  })

  it("#given win32 ulw-loop command #when writing omo.cmd #then preserves the ulw-loop token", async () => {
    // given
    const fixture = await createRepoFixture()

    // when
    const link = await linkRootRuntimeBin({ ...fixture, platform: "win32" })

    // then
    if (link === null) throw new Error("expected runtime wrapper link")
    const wrapper = await readFile(link.path, "utf8")
    expect(wrapper).toMatch(
      /^if "%~1"=="ulw-loop" if exist "[^"\r\n]*omo-ulw-loop\.cmd" "[^"\r\n]*omo-ulw-loop\.cmd" %\*\r$/m,
    )
    expect(wrapper).not.toContain("shift")
  })
})

describe("legacy omo reclamation across link kinds", () => {
  it("#given bin/omo is a symlink resolving to a marker-bearing wrapper #when writing the canonical wrapper #then removes the symlink and keeps its target", async () => {
    // given
    const fixture = await createRepoFixture()
    await mkdir(fixture.binDir, { recursive: true })
    const target = join(fixture.repoRoot, "generated-wrapper.sh")
    await writeFile(target, "#!/bin/sh\n# OMO_GENERATED_RUNTIME_WRAPPER\necho stale\n")
    await symlink(target, join(fixture.binDir, "omo"))

    // when
    await linkRootRuntimeBin({ ...fixture, platform: "linux" })

    // then
    await expect(lstat(join(fixture.binDir, "omo"))).rejects.toThrow()
    expect(await readFile(target, "utf8")).toContain("OMO_GENERATED_RUNTIME_WRAPPER")
  })

  it("#given bin/omo is a symlink to an unmarked user file #when writing the canonical wrapper #then preserves the symlink", async () => {
    // given
    const fixture = await createRepoFixture()
    await mkdir(fixture.binDir, { recursive: true })
    const target = join(fixture.repoRoot, "my-own-script.sh")
    await writeFile(target, "#!/bin/sh\necho mine\n")
    await symlink(target, join(fixture.binDir, "omo"))

    // when
    await linkRootRuntimeBin({ ...fixture, platform: "linux" })

    // then
    const entry = await lstat(join(fixture.binDir, "omo"))
    expect(entry.isSymbolicLink()).toBe(true)
  })

  it("#given bin/omo is a dangling symlink #when writing the canonical wrapper #then completes without throwing", async () => {
    // given
    const fixture = await createRepoFixture()
    await mkdir(fixture.binDir, { recursive: true })
    await symlink(join(fixture.repoRoot, "missing-target.sh"), join(fixture.binDir, "omo"))

    // when
    const link = await linkRootRuntimeBin({ ...fixture, platform: "linux" })

    // then
    expect(link?.name).toBe("omo-agent-toolkit")
  })

  it("#given bin/omo is a standalone omo binary embedding the marker past its header #when writing the canonical wrapper #then preserves it byte-identical", async () => {
    // given: the standalone omo build bundles this installer, so the marker string sits in its payload
    const fixture = await createRepoFixture()
    await mkdir(fixture.binDir, { recursive: true })
    const legacyPath = join(fixture.binDir, "omo")
    await writeFile(legacyPath, STANDALONE_OMO_BINARY)

    // when
    await linkRootRuntimeBin({ ...fixture, platform: "linux" })

    // then
    expect(await readFile(legacyPath)).toEqual(STANDALONE_OMO_BINARY)
  })

  it("#given bin/omo is a symlink to a standalone omo binary embedding the marker #when writing the canonical wrapper #then preserves the symlink", async () => {
    // given
    const fixture = await createRepoFixture()
    await mkdir(fixture.binDir, { recursive: true })
    const target = join(fixture.repoRoot, "omo-standalone")
    await writeFile(target, STANDALONE_OMO_BINARY)
    await symlink(target, join(fixture.binDir, "omo"))

    // when
    await linkRootRuntimeBin({ ...fixture, platform: "linux" })

    // then
    const entry = await lstat(join(fixture.binDir, "omo"))
    expect(entry.isSymbolicLink()).toBe(true)
  })

  it("#given bin/omo is an ELF image whose second line is the wrapper marker #when writing the canonical wrapper #then preserves it byte-identical", async () => {
    // given: a compiled native binary can carry the exact marker line where a wrapper keeps it (#10205)
    const fixture = await createRepoFixture()
    await mkdir(fixture.binDir, { recursive: true })
    const native = Buffer.concat([
      Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]),
      Buffer.from("\n# OMO_GENERATED_RUNTIME_WRAPPER\n"),
      Buffer.alloc(8192),
    ])
    const nativePath = join(fixture.binDir, "omo")
    await writeFile(nativePath, native)

    // when
    await linkRootRuntimeBin({ ...fixture, platform: "linux" })

    // then
    expect(await readFile(nativePath)).toEqual(native)
  })

  it("#given the OmO Native installer recorded bin/omo as its binPath #when writing the canonical wrapper #then leaves that file alone even if it reads like a wrapper", async () => {
    // given
    const fixture = await createRepoFixture()
    const home = mkdtempSync(join(tmpdir(), "omo-codex-native-home-"))
    await mkdir(fixture.binDir, { recursive: true })
    const nativePath = join(fixture.binDir, "omo")
    const content = "#!/bin/sh\n# OMO_GENERATED_RUNTIME_WRAPPER\n"
    await writeFile(nativePath, content)
    await mkdir(join(home, ".omo"), { recursive: true })
    await writeFile(join(home, ".omo", "install.json"), JSON.stringify({ method: "standalone", binPath: nativePath }))
    const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE }
    process.env.HOME = home
    process.env.USERPROFILE = home
    try {
      // when
      await linkRootRuntimeBin({ ...fixture, platform: "linux" })
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      await rm(home, { recursive: true, force: true })
    }

    // then
    expect(await readFile(nativePath, "utf8")).toBe(content)
  })
})

describe("command shim header checks on the win32 link path", () => {
  async function createPluginFixture(): Promise<{ root: string; pluginRoot: string; binDir: string }> {
    const root = mkdtempSync(join(tmpdir(), "omo-codex-shim-header-"))
    const pluginRoot = join(root, "plugin")
    const binDir = join(root, "bin")
    await mkdir(pluginRoot, { recursive: true })
    await writeFile(join(pluginRoot, "target.cjs"), "console.log('hi')\n")
    await writeFile(
      join(pluginRoot, "package.json"),
      JSON.stringify({
        name: "shim-header-fixture",
        bin: { mytool: "target.cjs" },
      }),
    )
    return { root, pluginRoot, binDir }
  }

  // A file that merely embeds the marker below its header, like a standalone binary
  // bundling the installer module, must not read as a generated command shim.
  const MARKER_BELOW_HEADER = `@echo off\r\nrem custom wrapper\r\n${COMMAND_SHIM_MARKER}\r\n`

  it("#given bin/mytool.cmd embeds the shim marker below its header #when linking plugin bins on win32 #then rejects and preserves the file byte-identical", async () => {
    // given
    const fixture = await createPluginFixture()
    try {
      await mkdir(fixture.binDir, { recursive: true })
      const shimPath = join(fixture.binDir, "mytool.cmd")
      await writeFile(shimPath, MARKER_BELOW_HEADER)

      // when
      await expect(linkCachedPluginBins({ ...fixture, platform: "win32" })).rejects.toThrow(
        "already exists and is not a generated command shim",
      )

      // then
      expect(await readFile(shimPath, "utf8")).toBe(MARKER_BELOW_HEADER)
    } finally {
      await rm(fixture.root, { recursive: true, force: true })
    }
  })

  it("#given bin/mytool.cmd is a genuine generated shim #when linking plugin bins on win32 #then overwrites it with the new shim", async () => {
    // given
    const fixture = await createPluginFixture()
    try {
      await mkdir(fixture.binDir, { recursive: true })
      const shimPath = join(fixture.binDir, "mytool.cmd")
      await writeFile(shimPath, windowsCommandShim(join(fixture.pluginRoot, "stale-target.cjs")))

      // when
      const linked = await linkCachedPluginBins({ ...fixture, platform: "win32" })

      // then
      expect(linked).toHaveLength(1)
      expect(linked[0].name).toBe("mytool")
      expect(await readFile(shimPath, "utf8")).toBe(windowsCommandShim(join(fixture.pluginRoot, "target.cjs")))
    } finally {
      await rm(fixture.root, { recursive: true, force: true })
    }
  })

  it("#given bin/omo.cmd embeds the shim marker below its header #when linking plugin bins on win32 #then preserves it", async () => {
    // given
    const fixture = await createPluginFixture()
    try {
      await mkdir(fixture.binDir, { recursive: true })
      const legacyPath = join(fixture.binDir, "omo.cmd")
      await writeFile(legacyPath, MARKER_BELOW_HEADER)

      // when
      const linked = await linkCachedPluginBins({ ...fixture, platform: "win32" })

      // then
      expect(linked).toHaveLength(1)
      expect(await readFile(legacyPath, "utf8")).toBe(MARKER_BELOW_HEADER)
    } finally {
      await rm(fixture.root, { recursive: true, force: true })
    }
  })

  it("#given bin/omo.cmd is a genuine generated shim #when linking plugin bins on win32 #then removes it", async () => {
    // given
    const fixture = await createPluginFixture()
    try {
      await mkdir(fixture.binDir, { recursive: true })
      const legacyPath = join(fixture.binDir, "omo.cmd")
      await writeFile(legacyPath, windowsCommandShim(join(fixture.pluginRoot, "stale-target.cjs")))

      // when
      const linked = await linkCachedPluginBins({ ...fixture, platform: "win32" })

      // then
      expect(linked).toHaveLength(1)
      await expect(lstat(legacyPath)).rejects.toThrow()
    } finally {
      await rm(fixture.root, { recursive: true, force: true })
    }
  })
})
