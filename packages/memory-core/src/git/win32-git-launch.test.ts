import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, win32 } from "node:path"

import { GitNotFoundError } from "./errors"
import { resolveHooksDir } from "./git-dir"
import { createNodeGitExec, type GitExecResult, type NodeGitExecRuntime } from "./exec"
import { GitBatchArgumentError, resolveWin32GitSync } from "./win32-git-launch"
import { resolveWin32Executable } from "./win32-executable"

type Runner = NonNullable<NodeGitExecRuntime["runCommand"]>

const OK: GitExecResult = { code: 0, stdout: "", stderr: "" }
// The Windows machine these rows model: the memory repository, a git on PATH, and the system's cmd.exe.
const MEMORY_REPO = "C:\\Users\\ann\\.omo\\memory\\repo"
const PATH_GIT = "C:\\Program Files\\Git\\cmd\\git.exe"
const CMD_EXE = "C:\\Windows\\System32\\cmd.exe"

const onDisk = (files: readonly string[]) => (path: string) =>
  files.some((file) => file.toLowerCase() === path.toLowerCase())

/**
 * What Windows launches for the executable it is handed: an absolute path as is, a bare name through its own
 * search, which looks in the working directory before PATH (Bun's which_for_spawn, libuv, cmd.exe).
 */
function windowsLaunches(executable: string, cwd: string, isFile: (path: string) => boolean, pathGit: string): string {
  if (win32.isAbsolute(executable)) return executable
  for (const extension of [".exe", ".cmd", ".bat", ".com"]) {
    const planted = win32.join(cwd, executable + extension)
    if (isFile(planted)) return planted
  }
  return pathGit
}

function recording(result: GitExecResult = OK) {
  const calls: { executable: string; argv: readonly string[]; verbatim: boolean }[] = []
  const environments: NodeJS.ProcessEnv[] = []
  const run: Runner = async (executable, argv, _options, environment, _platform, launch) => {
    calls.push({ executable, argv, verbatim: launch?.verbatimArguments === true })
    environments.push(environment)
    return result
  }
  return { calls, environments, run }
}

describe("memory git on Windows starts from PATH only (#12146, #15784)", () => {
  test("#given a git.cmd in the memory repository and git on PATH #when memory git runs #then Windows launches PATH git, never the planted file", async () => {
    // given: the key-symmetry test's own leaf, a git.cmd whose only line calls git.cmd, at the repository root
    const files = [win32.join(MEMORY_REPO, "git.cmd"), PATH_GIT]
    const isFile = onDisk(files)
    const { calls, run } = recording()
    const exec = createNodeGitExec({ platform: "win32", runCommand: run, isFile })

    // when
    await exec.run(["rev-parse", "HEAD"], {
      cwd: MEMORY_REPO,
      timeoutMs: 5000,
      env: { PATH: "C:\\Program Files\\Git\\cmd" },
    })

    // then
    expect(calls).toHaveLength(1)
    const launched = windowsLaunches(calls[0]?.executable ?? "", MEMORY_REPO, isFile, PATH_GIT)
    expect(launched).toBe(PATH_GIT)
    expect(launched.toLowerCase().startsWith(`${MEMORY_REPO.toLowerCase()}\\`)).toBe(false)
  })

  for (const entry of [".", "bin", "C:bin", "\\Git\\cmd"]) {
    test(`#given git only behind the PATH entry ${JSON.stringify(entry)} #when memory git runs #then that entry is never searched`, async () => {
      // given: each of these entries is a lookup relative to the working directory
      const relativeGit = win32.join(entry, "git.exe")
      const { calls, run } = recording()
      const exec = createNodeGitExec({ platform: "win32", runCommand: run, isFile: onDisk([relativeGit]) })
      const cwd = mkdtempSync(join(tmpdir(), "omo-12146-"))
      try {
        // when / then
        await expect(exec.run(["status"], { cwd, timeoutMs: 5000, env: { PATH: entry } })).rejects.toBeInstanceOf(
          GitNotFoundError,
        )
        expect(calls).toEqual([])
      } finally {
        rmSync(cwd, { recursive: true, force: true })
      }
    })
  }

  test("#given NoDefaultCurrentDirectoryInExePath set or unset #when git resolves #then the result is the same PATH git", () => {
    const isFile = onDisk([PATH_GIT, win32.join(MEMORY_REPO, "git.exe")])
    const base = { PATH: "C:\\Program Files\\Git\\cmd" }
    expect(resolveWin32Executable("git", base, isFile)).toBe(PATH_GIT)
    expect(resolveWin32Executable("git", { ...base, NoDefaultCurrentDirectoryInExePath: "1" }, isFile)).toBe(PATH_GIT)
  })

  test("#given quoted, empty, UNC and .com entries #when git resolves #then .exe/.cmd/.bat in any directory come before .com", () => {
    const isFile = onDisk(["C:\\First\\git.com", "\\\\server\\share\\tools\\git.exe"])
    const environment = { Path: '"C:\\First";;\\\\server\\share\\tools' }
    expect(resolveWin32Executable("git", environment, isFile)).toBe("\\\\server\\share\\tools\\git.exe")
    expect(resolveWin32Executable("git", environment, onDisk(["C:\\First\\git.com"]))).toBe("C:\\First\\git.com")
  })

  test("#given git on PATH is only a batch wrapper #when memory git runs #then cmd.exe runs it by its absolute path with verbatim arguments", async () => {
    // given
    const wrapper = "C:\\Tools\\git.cmd"
    const { calls, run } = recording()
    const exec = createNodeGitExec({ platform: "win32", runCommand: run, isFile: onDisk([wrapper]) })

    // when
    await exec.run(["status", "--porcelain"], {
      cwd: MEMORY_REPO,
      timeoutMs: 5000,
      env: { PATH: "C:\\Tools", SystemRoot: "C:\\Windows" },
    })

    // then: cmd.exe gets the absolute wrapper, so it never searches the working directory for the first token
    expect(calls).toEqual([
      {
        executable: CMD_EXE,
        // The hooks pin (#12367) travels in the environment, so argv holds no path (#15981).
        argv: ["/d", "/s", "/c", `""C:\\Tools\\git.cmd" "-c" "core.fsmonitor=false" "status" "--porcelain""`],
        verbatim: true,
      },
    ])
  })

  for (const wrapper of ["C:\\Tools\\git.cmd", "C:\\Tools\\git.bat"]) {
    test(`#given a memory root whose path holds & and % #when memory git runs through ${wrapper} #then it starts and the hooks pin reaches git through the environment`, async () => {
      // given: a root cmd.exe would read as command syntax if it were an argument
      const root = "C:\\Users\\ann\\R&D 100%\\.omo\\memory\\repo"
      const { calls, environments, run } = recording()
      const exec = createNodeGitExec({ platform: "win32", runCommand: run, isFile: onDisk([wrapper]) })

      // when
      await exec.run(["commit", "-m", "note"], {
        cwd: root,
        timeoutMs: 5000,
        env: { PATH: "C:\\Tools", SystemRoot: "C:\\Windows" },
      })

      // then
      expect(calls).toEqual([
        {
          executable: CMD_EXE,
          argv: ["/d", "/s", "/c", `""${wrapper}" "-c" "core.fsmonitor=false" "commit" "-m" "note""`],
          verbatim: true,
        },
      ])
      expect(environments[0]).toMatchObject({
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "core.hooksPath",
        GIT_CONFIG_VALUE_0: resolveHooksDir(root),
      })
    })
  }

  for (const argument of ['a"b', "50%", "a&b", "a|b", "a<b", "a>b", "a^b", "a\nb"]) {
    test(`#given a batch-wrapper git #when an argument holds ${JSON.stringify(argument)} #then it is refused before anything starts`, async () => {
      const { calls, run } = recording()
      const exec = createNodeGitExec({ platform: "win32", runCommand: run, isFile: onDisk(["C:\\Tools\\git.bat"]) })

      await expect(
        exec.run(["commit", "-m", argument], {
          cwd: MEMORY_REPO,
          timeoutMs: 5000,
          env: { PATH: "C:\\Tools", SystemRoot: "C:\\Windows" },
        }),
      ).rejects.toBeInstanceOf(GitBatchArgumentError)
      expect(calls).toEqual([])
    })
  }

  test("#given a git found once #when it runs again #then PATH is not searched again, and a vanished git is looked up once more", async () => {
    // given
    const looked: string[] = []
    let present = [PATH_GIT]
    const isFile = (path: string) => {
      looked.push(path)
      return onDisk(present)(path)
    }
    const spawned: string[] = []
    const exec = createNodeGitExec({
      platform: "win32",
      isFile,
      runCommand: async (executable) => {
        spawned.push(executable)
        if (!present.includes(executable)) {
          throw new GitNotFoundError({ cause: Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }) })
        }
        return OK
      },
    })
    const options = { cwd: MEMORY_REPO, timeoutMs: 5000, env: { PATH: "C:\\Program Files\\Git\\cmd;D:\\Git\\cmd" } }

    // when: two runs, then git moves to the second PATH directory
    await exec.run(["status"], options)
    const lookups = looked.length
    await exec.run(["status"], options)
    present = ["D:\\Git\\cmd\\git.exe"]
    await exec.run(["status"], options)

    // then
    expect(looked.length).toBeGreaterThan(lookups)
    expect(spawned).toEqual([PATH_GIT, PATH_GIT, PATH_GIT, "D:\\Git\\cmd\\git.exe"])
  })

  test("#given no git anywhere #when the memory repository is missing #then git answers exit 128 as before", async () => {
    const { calls, run } = recording()
    const exec = createNodeGitExec({ platform: "win32", runCommand: run, isFile: () => false })

    const result = await exec.run(["rev-parse", "HEAD"], {
      cwd: join(tmpdir(), "omo-12146-absent", "repo"),
      timeoutMs: 5000,
      env: { PATH: "C:\\Program Files\\Git\\cmd" },
    })

    expect(result.code).toBe(128)
    expect(calls).toEqual([])
  })

  test("#given no git anywhere #when the memory repository exists #then GitNotFoundError carries an ENOENT cause", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "omo-12146-"))
    const exec = createNodeGitExec({ platform: "win32", runCommand: recording().run, isFile: () => false })
    try {
      const error = await exec
        .run(["status"], { cwd, timeoutMs: 5000, env: { PATH: "C:\\Program Files\\Git\\cmd" } })
        .then(
          () => undefined,
          (failure: unknown) => failure,
        )
      expect(error).toBeInstanceOf(GitNotFoundError)
      expect(((error as GitNotFoundError).cause as NodeJS.ErrnoException).code).toBe("ENOENT")
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })

  for (const [name, root, git] of [
    ["ProgramFiles", "C:\\Program Files", "C:\\Program Files\\Git\\cmd\\git.exe"],
    ["ProgramW6432", "D:\\Program Files", "D:\\Program Files\\Git\\cmd\\git.exe"],
    ["ProgramFiles(x86)", "C:\\Program Files (x86)", "C:\\Program Files (x86)\\Git\\cmd\\git.exe"],
    ["LOCALAPPDATA", "C:\\Users\\ann\\AppData\\Local", "C:\\Users\\ann\\AppData\\Local\\Programs\\Git\\cmd\\git.exe"],
  ] as const) {
    test(`#given git only under ${name} #when a synchronous caller resolves git #then that install is found`, () => {
      expect(resolveWin32GitSync({ PATH: "C:\\Windows\\System32", [name]: root }, onDisk([git]))).toBe(git)
    })
  }

  test("#given linux or darwin #when memory git runs #then the bare name is handed over unchanged", async () => {
    for (const platform of ["linux", "darwin"] as const) {
      const { calls, run } = recording()
      await createNodeGitExec({ platform, runCommand: run, isFile: () => true }).run(["status"], {
        cwd: MEMORY_REPO,
        timeoutMs: 5000,
        env: { PATH: "/usr/bin" },
      })
      expect(calls.map((call) => call.executable)).toEqual(["git"])
    }
  })
})
