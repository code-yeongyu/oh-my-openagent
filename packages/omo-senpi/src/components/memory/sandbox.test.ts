import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { rmSyncEfaultTolerant } from "./teardown.test-support"

import type { ReflectionSpawnArgs } from "./worker/spawn"
import { buildSandboxTransform, SandboxUnavailableError, type SandboxPolicy, type SandboxUsability } from "./sandbox"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0))
    rmSyncEfaultTolerant(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
})

/**
 * Helper to handle potentially async transforms. In tests with custom sync probes,
 * the result is sync; unwrap it if needed for type safety.
 */
function unwrapTransformResult(result: ReflectionSpawnArgs | Promise<ReflectionSpawnArgs>): ReflectionSpawnArgs {
  if (result instanceof Promise) {
    throw new Error("Transform returned a Promise in a sync context - did you forget to await?")
  }
  return result
}

function fixture(): {
  readonly root: string
  readonly parentRepo: string
  readonly worktree: string
  readonly gitCommonDir: string
  readonly payloadPaths: readonly string[]
} {
  const root = mkdtempSync(join(tmpdir(), "omo-memory-sandbox-"))
  roots.push(root)
  const parentRepo = join(root, "parent")
  const worktree = join(parentRepo, "runtime", "worktree")
  const gitCommonDir = join(parentRepo, ".git")
  const payloadDir = join(root, "payload")
  const payloadPaths = [join(payloadDir, "transcript.json"), join(payloadDir, "persona.md")]
  for (const dir of [worktree, gitCommonDir, payloadDir]) mkdirSync(dir, { recursive: true })
  for (const path of payloadPaths) writeFileSync(path, "payload")
  return { root, parentRepo, worktree, gitCommonDir, payloadPaths }
}

function spawnArgs(worktree: string): ReflectionSpawnArgs {
  const sessionDir = dirname(worktree)
  return {
    attempt: 1,
    hardDeadlineAt: Date.now() + 10_000,
    category: "quick",
    conversationIds: ["conversation-a"],
    model: "fixture/model",
    command: "/bin/sh",
    args: ["-c", "exit 0"],
    cwd: worktree,
    env: { PATH: process.env.PATH },
    detached: true,
    paths: {
      sessionDir,
      worktree,
      gitCommonDir: join(dirname(worktree), ".git"),
      transcript: join(sessionDir, "transcript.json"),
      persona: join(sessionDir, "persona.md"),
      prompt: join(sessionDir, "prompt.md"),
      commitMessage: join(sessionDir, "commit-message.txt"),
    },
  }
}

function build(
  policy: SandboxPolicy,
  options: {
    readonly platform?: NodeJS.Platform
    readonly which?: (command: string) => string | undefined
    readonly probe?: (executable: string) => SandboxUsability
  } = {},
) {
  const setup = fixture()
  return {
    setup,
    transform: buildSandboxTransform({
      policy,
      worktreeDir: setup.worktree,
      gitCommonDir: setup.gitCommonDir,
      payloadPaths: setup.payloadPaths,
      command: "/bin/sh",
      env: { PATH: process.env.PATH },
      platform: options.platform,
      which: options.which,
      probe: options.probe,
    }),
  }
}

describe("reflection worker OS sandbox", () => {
  test("#given the reflection sandbox transform with the agent dir in runtimeWrites #when the Darwin profile is generated #then the whole agent dir is writable, so every senpi lock file under it (settings, auth, hooks-state) is too", () => {
    // given: identity-runtime passes resolveAgentDir() through runtimeWrites; the transform itself
    // never resolves the agent home (that would read process-wide state the caller never passed).
    const { setup } = build("required", { platform: "darwin", which: () => "/usr/bin/sandbox-exec" })
    const agentDir = join(setup.root, "agent")
    mkdirSync(agentDir, { recursive: true })
    const transform = buildSandboxTransform({
      policy: "required",
      worktreeDir: setup.worktree,
      gitCommonDir: setup.gitCommonDir,
      payloadPaths: setup.payloadPaths,
      runtimeWrites: [agentDir],
      command: "/bin/sh",
      env: { PATH: process.env.PATH },
      platform: "darwin",
      which: () => "/usr/bin/sandbox-exec",
    })

    // when
    const profile = unwrapTransformResult(transform(spawnArgs(setup.worktree))).args[1] ?? ""

    // then: one subpath grant on the agent dir covers settings.json.lock, auth.json.lock and hooks-state.json.lock
    const realAgentDir = realpathSync(agentDir)
    expect(profile).toContain(`(allow file-write* (subpath ${JSON.stringify(realAgentDir)}))`)
    for (const lock of ["settings.json.lock", "auth.json.lock", "hooks-state.json.lock"]) {
      expect(dirname(join(realAgentDir, lock))).toBe(realAgentDir)
    }
  }, 30_000)

  test.skipIf(process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec"))(
    "#given the real Darwin seatbelt #when a child writes inside the worktree and its parent repo #then only the worktree write succeeds",
    () => {
      // given
      const { setup, transform } = build("required", { platform: "darwin", which: () => "/usr/bin/sandbox-exec" })
      const allowed = join(setup.worktree, "allowed.txt")
      const denied = join(setup.parentRepo, "denied.txt")

      // when
      const allowedRun = unwrapTransformResult(
        transform({ ...spawnArgs(setup.worktree), args: ["-c", `echo allowed > '${allowed}'`] }),
      )
      const allowedResult = Bun.spawnSync([allowedRun.command, ...allowedRun.args], {
        cwd: allowedRun.cwd,
        env: allowedRun.env,
      })
      const deniedRun = unwrapTransformResult(
        transform({ ...spawnArgs(setup.worktree), args: ["-c", `echo denied > '${denied}'`] }),
      )
      const deniedResult = Bun.spawnSync([deniedRun.command, ...deniedRun.args], {
        cwd: deniedRun.cwd,
        env: deniedRun.env,
      })

      // then
      expect(allowedResult.exitCode).toBe(0)
      expect(existsSync(allowed)).toBe(true)
      expect(deniedResult.exitCode).not.toBe(0)
      expect(deniedResult.stderr.toString()).toMatch(/Operation not permitted|Sandbox/)
      expect(existsSync(denied)).toBe(false)
    },
  )

  test("#given Darwin payloads and a foreign agent root #when the profile is generated #then payload reads and network remain allowed while foreign reads are denied", () => {
    // given
    const setup = fixture()
    const foreignRoot = join(setup.root, "foreign-agent")
    mkdirSync(foreignRoot)
    const transform = buildSandboxTransform({
      policy: "required",
      worktreeDir: setup.worktree,
      gitCommonDir: setup.gitCommonDir,
      payloadPaths: setup.payloadPaths,
      foreignRoots: [foreignRoot],
      command: "/bin/sh",
      env: { PATH: process.env.PATH },
      platform: "darwin",
      which: () => "/usr/bin/sandbox-exec",
    })

    // when
    const transformed = unwrapTransformResult(transform(spawnArgs(setup.worktree)))
    const profile = transformed.args[1]

    // then
    expect(profile).toContain("(allow default)")
    expect(profile).toContain(
      `(allow file-read* (literal ${JSON.stringify(realpathSync(setup.payloadPaths[0] ?? ""))}))`,
    )
    expect(profile).toContain(`(deny file-read* (subpath ${JSON.stringify(realpathSync(foreignRoot))}))`)
    expect(transformed.env.TMPDIR).toBe(join(realpathSync(dirname(setup.payloadPaths[0] ?? "")), ".sandbox-tmp"))
  }, 30_000)

  test("#given the Darwin profile #when git-shell children run inside it #then device nodes they stream through stay writable", () => {
    // given
    const setup = fixture()
    const transform = buildSandboxTransform({
      policy: "required",
      worktreeDir: setup.worktree,
      gitCommonDir: setup.gitCommonDir,
      payloadPaths: setup.payloadPaths,
      command: "/bin/sh",
      env: { PATH: process.env.PATH },
      platform: "darwin",
      which: () => "/usr/bin/sandbox-exec",
    })

    // when
    const profile = unwrapTransformResult(transform(spawnArgs(setup.worktree))).args[1]

    // then
    // git opens /dev/null read-write for stream redirection and the shell touches /dev/tty; the
    // earlier (deny file-write*) blanket killed every `git commit` inside a reflection child.
    expect(profile).toContain('(allow file-write* (literal "/dev/null"))')
    expect(profile).toContain('(allow file-write* (literal "/dev/tty"))')
  }, 30_000)

  test("#given Linux with bwrap available #when spawn arguments are transformed #then the root is read-only while worktree and git state are rebound writable", async () => {
    // given
    const { setup, transform } = build("required", {
      platform: "linux",
      which: () => "/usr/bin/bwrap",
      probe: () => ({ usable: true }),
    })

    // when
    const result = transform(spawnArgs(setup.worktree))
    const transformed = result instanceof Promise ? await result : result

    // then
    expect(transform.wasSandboxed).toBe(true)
    expect(transformed.command).toBe("/usr/bin/bwrap")
    expect(transformed.args).toEqual([
      "--ro-bind",
      "/",
      "/",
      "--dev-bind",
      "/dev",
      "/dev",
      "--tmpfs",
      "/tmp",
      "--bind",
      realpathSync(setup.worktree),
      realpathSync(setup.worktree),
      "--bind",
      realpathSync(setup.gitCommonDir),
      realpathSync(setup.gitCommonDir),
      "--chdir",
      setup.worktree,
      "--",
      "/bin/sh",
      "-c",
      "exit 0",
    ])
  }, 30_000)

  test("#given a bare inner command available on the child PATH #when sandbox arguments are transformed #then the wrapper receives its absolute path", async () => {
    // given
    const setup = fixture()
    const original = {
      ...spawnArgs(setup.worktree),
      command: basename(process.execPath),
      env: { PATH: dirname(process.execPath) },
    }
    const transform = buildSandboxTransform({
      policy: "required",
      worktreeDir: setup.worktree,
      gitCommonDir: setup.gitCommonDir,
      payloadPaths: setup.payloadPaths,
      command: original.command,
      env: original.env,
      platform: "linux",
      which: () => "/usr/bin/bwrap",
      probe: () => ({ usable: true }),
    })

    // when
    const result = transform(original)
    const transformed = result instanceof Promise ? await result : result

    // then
    expect(transformed.command).toBe("/usr/bin/bwrap")
    expect(transformed.args.slice(-4)).toEqual(["--", process.execPath, "-c", "exit 0"])
  }, 30_000)

  test("#given a bare inner command missing from the child PATH #when sandbox arguments are transformed #then it degrades to identity with an explicit warning", () => {
    // given
    const setup = fixture()
    const original = { ...spawnArgs(setup.worktree), command: "missing-senpi", env: { PATH: "" } }
    const transform = buildSandboxTransform({
      policy: "required",
      worktreeDir: setup.worktree,
      gitCommonDir: setup.gitCommonDir,
      payloadPaths: setup.payloadPaths,
      command: original.command,
      env: original.env,
      platform: "linux",
      which: () => "/usr/bin/bwrap",
      probe: () => ({ usable: true }),
    })

    // when
    const wasSandboxedBeforeSpawn = transform.wasSandboxed
    const transformed = unwrapTransformResult(transform(original))

    // then
    expect(wasSandboxedBeforeSpawn).toBe(false)
    expect(transformed).toBe(original)
    expect(transform.wasSandboxed).toBe(false)
    expect(transform.warning).toContain('inner command "missing-senpi" is not absolute and could not be resolved')
  }, 30_000)

  test("#given required policy without a platform sandbox #when the transform is built #then a typed unavailable error is thrown", () => {
    // given
    const setup = fixture()

    // when
    const buildRequired = () =>
      buildSandboxTransform({
        policy: "required",
        worktreeDir: setup.worktree,
        gitCommonDir: setup.gitCommonDir,
        payloadPaths: setup.payloadPaths,
        command: "/bin/sh",
        env: { PATH: process.env.PATH },
        platform: "linux",
        which: () => undefined,
      })

    // then
    expect(buildRequired).toThrow(SandboxUnavailableError)
    expect(buildRequired).toThrow("required reflection sandbox unavailable on linux: bwrap not found")
  }, 30_000)

  test("#given auto policy without a platform sandbox #when spawn arguments are transformed #then they pass through with an explicit warning", () => {
    // given
    const { setup, transform } = build("auto", { platform: "linux", which: () => undefined })
    const original = spawnArgs(setup.worktree)

    // when
    const transformed = unwrapTransformResult(transform(original))

    // then
    expect(transformed).toBe(original)
    expect(transform.wasSandboxed).toBe(false)
    expect(transform.warning).toBe(
      "reflection sandbox unavailable on linux: bwrap not found; running unsandboxed because policy is auto",
    )
  }, 30_000)

  test("#given off policy #when the transform is built and used #then detection is skipped and spawn arguments pass through", () => {
    // given
    const { setup, transform } = build("off", {
      platform: "linux",
      which: () => {
        throw new Error("must not detect")
      },
    })
    const original = spawnArgs(setup.worktree)

    // when
    const transformed = unwrapTransformResult(transform(original))

    // then
    expect(transformed).toBe(original)
    expect(transform.wasSandboxed).toBe(false)
    expect(transform.warning).toBeUndefined()
  }, 30_000)

  test("#given Linux where bwrap exists but cannot create a user namespace #when auto policy is used #then spawn arguments pass through with a warning naming the probe reason", () => {
    // given: issue #6873 - /usr/bin/bwrap is installed on Ubuntu 24.04+, so existence alone
    // selects the sandbox, but every child dies at spawn on the uid-map denial.
    const { setup, transform } = build("auto", {
      platform: "linux",
      which: () => "/usr/bin/bwrap",
      probe: () => ({ usable: false, reason: "smoke test exited 1: bwrap: setting up uid map: Permission denied" }),
    })
    const original = spawnArgs(setup.worktree)

    // when
    const transformed = unwrapTransformResult(transform(original))

    // then
    expect(transformed).toBe(original)
    expect(transform.wasSandboxed).toBe(false)
    expect(transform.warning ?? "").toContain("setting up uid map: Permission denied")
    expect(transform.warning ?? "").toContain("running unsandboxed because policy is auto")
  }, 30_000)

  test("#given Linux where bwrap exists but cannot create a user namespace #when required policy is used #then the build fails closed with a typed error", () => {
    // given
    const setup = fixture()

    // when
    const buildRequired = () =>
      buildSandboxTransform({
        policy: "required",
        worktreeDir: setup.worktree,
        gitCommonDir: setup.gitCommonDir,
        payloadPaths: setup.payloadPaths,
        command: "/bin/sh",
        env: { PATH: process.env.PATH },
        platform: "linux",
        which: () => "/usr/bin/bwrap",
        probe: () => ({ usable: false, reason: "smoke test exited 1: bwrap: setting up uid map: Permission denied" }),
      })

    // then
    expect(buildRequired).toThrow(SandboxUnavailableError)
    expect(buildRequired).toThrow("setting up uid map: Permission denied")
  }, 30_000)

  test("#given Linux where the bwrap probe reports a usable sandbox #when spawn arguments are transformed #then the child is still wrapped", () => {
    // given: guards the degrade path against over-firing on a healthy host.
    const { setup, transform } = build("auto", {
      platform: "linux",
      which: () => "/usr/bin/bwrap",
      probe: () => ({ usable: true }),
    })

    // when
    const transformed = unwrapTransformResult(transform(spawnArgs(setup.worktree)))

    // then
    expect(transform.wasSandboxed).toBe(true)
    expect(transform.warning).toBeUndefined()
    expect(transformed.command).toBe("/usr/bin/bwrap")
  }, 30_000)

  test.skipIf(process.platform === "win32")(
    "#given a bwrap whose first smoke times out and later ones succeed #when two reflection spawns are transformed #then the first runs unsandboxed and the second gets the sandbox",
    async () => {
      // given: a stand-in bwrap whose first invocation never exits; the default probe runs it
      // because the resolved path exists on this machine.
      const binDir = mkdtempSync(join(tmpdir(), "omo-memory-sandbox-bwrap-"))
      roots.push(binDir)
      const executable = join(binDir, "bwrap")
      writeFileSync(
        executable,
        '#!/bin/sh\nprintf \'spawn\\n\' >> "$0.spawns"\nif [ ! -e "$0.hung" ]; then : > "$0.hung"; exec sleep 30; fi\nexit 0\n',
      )
      chmodSync(executable, 0o755)
      const { setup, transform } = build("auto", { platform: "linux", which: () => executable })

      // when
      const firstResult = transform(spawnArgs(setup.worktree))
      const first = firstResult instanceof Promise ? await firstResult : firstResult
      const secondResult = transform(spawnArgs(setup.worktree))
      const second = secondResult instanceof Promise ? await secondResult : secondResult

      // then
      expect(first.command).toBe("/bin/sh")
      expect(second.command).toBe(executable)
      expect(second.args.slice(-4)).toEqual(["--", "/bin/sh", "-c", "exit 0"])
      expect(readFileSync(`${executable}.spawns`, "utf8")).toBe("spawn\nspawn\n")
    },
    30_000,
  )

  test("#given off policy on Linux #when the transform is built #then the usability probe never runs", () => {
    // given: probing costs a child spawn, and policy off must never pay it.
    const { setup, transform } = build("off", {
      platform: "linux",
      which: () => "/usr/bin/bwrap",
      probe: () => {
        throw new Error("must not probe when policy is off")
      },
    })
    const original = spawnArgs(setup.worktree)

    // when
    const transformed = unwrapTransformResult(transform(original))

    // then
    expect(transformed).toBe(original)
    expect(transform.wasSandboxed).toBe(false)
  }, 30_000)

  test("#given Linux where bwrap is absent #when auto policy is used #then the missing-executable path wins and the probe never runs", () => {
    // given: probing a path that was never resolved would spawn nothing meaningful.
    const { setup, transform } = build("auto", {
      platform: "linux",
      which: () => undefined,
      probe: () => {
        throw new Error("must not probe an unresolved executable")
      },
    })
    const original = spawnArgs(setup.worktree)

    // when
    const transformed = unwrapTransformResult(transform(original))

    // then
    expect(transformed).toBe(original)
    expect(transform.warning).toContain("bwrap not found")
  }, 30_000)

  test("#given Darwin with sandbox-exec available #when the transform is built #then the bwrap probe never runs", () => {
    // given: the smoke probe is linux-only; Darwin uses seatbelt.
    const { setup, transform } = build("required", {
      platform: "darwin",
      which: () => "/usr/bin/sandbox-exec",
      probe: () => {
        throw new Error("must not probe on darwin")
      },
    })

    // when
    const transformed = unwrapTransformResult(transform(spawnArgs(setup.worktree)))

    // then
    expect(transform.wasSandboxed).toBe(true)
    expect(transformed.command).toBe("/usr/bin/sandbox-exec")
  }, 30_000)
})
