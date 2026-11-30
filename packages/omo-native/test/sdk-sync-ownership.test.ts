import { ADMITTED_TERMINAL_HOSTS } from "../admitted-terminals"
import { describe, expect, test } from "bun:test"
import { mkdir, readFile, rename, symlink, writeFile } from "node:fs/promises"
import { realpathSync } from "node:fs"
import { join, posix, win32 } from "node:path"

import type { AccountHttp, PairingHttp } from "../../memory-core/src/sync/account/index.ts"
import { createInMemoryDeviceKeyring } from "../../memory-core/src/sync/keyring-port"
import { DECISION_FILE, UNDECIDED_FILE } from "../../memory-core/src/sync/engine/ownership-decision.ts"
import { assembleOmoSdk } from "../../omo-senpi/src/components/omo-sdk/assembly.ts"
import type { OmoPrincipal } from "../../omo-senpi/src/components/omo-sdk/contract/principal.ts"
import { temporaryHome } from "../../omo-opencode/src/cli/service-auth/test-support"
import { classifyTerminal } from "../../omo-senpi/src/components/omo-sdk/terminal-check/check"
import {
  listedEmulatorWorld,
  virtualConsoleWorld,
  terminalPorts,
  type World,
} from "../../omo-senpi/src/components/omo-sdk/terminal-check/fake.test-support"
import { TERMINAL_HOSTS } from "../../omo-senpi/src/components/omo-sdk/terminal-check/hosts"
import { createSyncCore, deviceOwnership, memoryRepoWithin, type SyncCorePorts } from "../sdk-sync-core"
import type { SyncContext } from "../sync-context"

const unused = (): never => {
  throw new Error("not used by this case")
}

type Memory = {
  readonly root: string
  /** A repository as the caller spells it, through `root`. */
  readonly repo: (id: string) => string
  /** The one spelling every sync.ownership answer gives for that repository: its realpath. */
  readonly canonical: (id: string) => string
}

// The memory root is handed out under a second spelling of the same directory (a junction, which Windows creates
// without privilege; a symlink elsewhere), as Windows hands out an 8.3 short temp path: an answer that echoes the
// caller's spelling instead of the repository's realpath shows here on every platform.
async function memoryWith(notices: Readonly<Record<string, { account: string; files: number }>>): Promise<Memory> {
  const home = await temporaryHome()
  await mkdir(join(home, "memory"))
  const root = join(home, "memory-alias")
  await symlink(join(home, "memory"), root, "junction")
  const repo = (id: string) => join(root, "agents", id, "repo")
  for (const [id, notice] of Object.entries(notices)) {
    await mkdir(join(repo(id), ".git"), { recursive: true })
    await writeFile(join(repo(id), ".git", UNDECIDED_FILE), JSON.stringify({ ...notice, at: 1 }))
  }
  return { root, repo, canonical: (id) => realpathSync.native(repo(id)) }
}

const decision = async (repo: string): Promise<unknown> =>
  JSON.parse(await readFile(join(repo, ".git", DECISION_FILE), "utf8").catch(() => "null"))

function rootOver(
  memory: Memory,
  options: {
    readonly principal?: OmoPrincipal
    readonly signedOut?: boolean
    /** The terminal the check sees (A1d's fake world); a virtual console, admitted under the shipped hosts, by default. */
    readonly terminal?: World
  } = {},
) {
  const context: SyncContext = {
    account: "acct",
    serviceDeviceId: "dev_svc",
    keyring: createInMemoryDeviceKeyring("p"),
    pinDir: join(memory.root, "sync-device"),
    chain: {} as AccountHttp,
    pairing: {} as PairingHttp,
    authority: { signal: new AbortController().signal, admit: <T>(dispatch: () => T): T => dispatch() },
  }
  const ports: SyncCorePorts = {
    approving: {
      clock: { now: () => 0 },
      run: async () => {
        throw new Error("approving is not used by the ownership calls")
      },
    },
    enabling: async () => {
      throw new Error("enabling is not used by the ownership calls")
    },
    recovery: async () => {
      throw new Error("recovery is not used by the ownership calls")
    },
    context: async () => {
      if (options.signedOut === true) {
        const { SignInError } = await import("../../omo-opencode/src/cli/service-auth/protocol")
        throw new SignInError("Not signed in. Run omo login first.")
      }
      return context
    },
    engineStatus: unused,
    ownership: deviceOwnership(memory.root),
    cwd: memory.root,
    terminal: () => classifyTerminal(terminalPorts(options.terminal ?? virtualConsoleWorld()), TERMINAL_HOSTS),
  }
  return assembleOmoSdk(
    {
      env: { OMO_SERVICE_API_URL: "https://accounts.example.test" },
      cwd: memory.root,
      ...(options.principal === undefined ? {} : { principal: options.principal }),
    },
    { cores: { sync: async () => createSyncCore(ports) } },
  )
}

describe("sync.ownership.list", () => {
  test("#given two memories wait for this account and one for another #when list runs #then it names this account's two with their file counts", async () => {
    const memory = await memoryWith({
      a: { account: "acct", files: 3 },
      b: { account: "other", files: 9 },
      c: { account: "acct", files: 1 },
    })
    expect(await rootOver(memory).sync.ownership.list({})).toEqual({
      kind: "ok",
      value: {
        waiting: [
          { repo: memory.canonical("a"), files: 3 },
          { repo: memory.canonical("c"), files: 1 },
        ],
      },
    })
  })

  test("#given a repo named #when list runs #then only that repository is answered", async () => {
    const memory = await memoryWith({ a: { account: "acct", files: 3 }, c: { account: "acct", files: 1 } })
    expect(await rootOver(memory).sync.ownership.list({ repo: memory.repo("c") })).toEqual({
      kind: "ok",
      value: { waiting: [{ repo: memory.canonical("c"), files: 1 }] },
    })
  })

  test("#given a device that is not signed in #when list runs #then it answers signed_out", async () => {
    const memory = await memoryWith({ a: { account: "acct", files: 3 } })
    expect(await rootOver(memory, { signedOut: true }).sync.ownership.list({})).toMatchObject({
      kind: "error",
      error: { code: "signed_out" },
    })
  })

  test("#given a connector root #when list runs #then the boundary refuses it", async () => {
    const memory = await memoryWith({ a: { account: "acct", files: 3 } })
    expect(
      await rootOver(memory, { principal: { kind: "connector", binding: "b-1" } }).sync.ownership.list({}),
    ).toMatchObject({ kind: "error", error: { code: "sender_not_allowed" } })
  })
})

describe("sync.ownership.setAside", () => {
  test("#given one memory waits #when setAside runs #then the decision is recorded for it and nothing names an upload", async () => {
    const memory = await memoryWith({ a: { account: "acct", files: 3 } })
    expect(await rootOver(memory).sync.ownership.setAside({})).toEqual({
      kind: "ok",
      value: { recorded: "set_aside", repo: memory.canonical("a") },
    })
    expect(await decision(memory.repo("a"))).toEqual({ account: "acct", decision: "set_aside", files: 0 })
  })

  test("#given nothing waits #when setAside runs #then it answers not_found and records nothing", async () => {
    const memory = await memoryWith({})
    expect(await rootOver(memory).sync.ownership.setAside({})).toMatchObject({
      kind: "error",
      error: { code: "not_found" },
    })
  })

  test("#given two memories wait and no repo is named #when setAside runs #then it answers ambiguous_target with both as candidates", async () => {
    const memory = await memoryWith({ a: { account: "acct", files: 3 }, c: { account: "acct", files: 1 } })
    expect(await rootOver(memory).sync.ownership.setAside({})).toMatchObject({
      kind: "error",
      error: {
        code: "ambiguous_target",
        details: {
          candidates: [
            { repo: memory.canonical("a"), files: 3 },
            { repo: memory.canonical("c"), files: 1 },
          ],
        },
      },
    })
    expect(await decision(memory.repo("a"))).toBeNull()
  })

  test("#given the named repository waits for another account #when setAside runs #then it answers account_mismatch naming that account and records nothing", async () => {
    const memory = await memoryWith({ b: { account: "other", files: 9 } })
    expect(await rootOver(memory).sync.ownership.setAside({ repo: memory.repo("b") })).toMatchObject({
      kind: "error",
      error: { code: "account_mismatch", details: { account: "other" } },
    })
    expect(await decision(memory.repo("b"))).toBeNull()
  })

  test("#given a session root #when setAside runs #then the boundary refuses it and records nothing", async () => {
    const memory = await memoryWith({ a: { account: "acct", files: 3 } })
    expect(
      await rootOver(memory, { principal: { kind: "session", session_id: "s-1" } }).sync.ownership.setAside({}),
    ).toMatchObject({ kind: "error", error: { code: "sender_not_allowed" } })
    expect(await decision(memory.repo("a"))).toBeNull()
  })
})

describe("sync.ownership.use", () => {
  test("#given one memory waits with the count the person was shown #when use runs #then the decision is recorded with that count", async () => {
    const memory = await memoryWith({ a: { account: "acct", files: 3 } })
    expect(await rootOver(memory).sync.ownership.use({ files: 3 })).toEqual({
      kind: "ok",
      value: { recorded: "use", repo: memory.canonical("a") },
    })
    expect(await decision(memory.repo("a"))).toEqual({ account: "acct", decision: "use", files: 3 })
  })

  test("#given the count moved since it was shown #when use runs #then it answers count_changed with the new count and records nothing", async () => {
    const memory = await memoryWith({ a: { account: "acct", files: 4 } })
    expect(await rootOver(memory).sync.ownership.use({ files: 3 })).toMatchObject({
      kind: "error",
      error: { code: "count_changed", details: { files: 4 } },
    })
    expect(await decision(memory.repo("a"))).toBeNull()
  })

  // Security design 5.2, steps 1 to 3, through the A1d check over its fake world: each refusal answers before the
  // context, the listing or any notice is read, and names the check's step and reason.
  for (const [given, world, step, reason] of [
    ["no controlling terminal", { ...virtualConsoleWorld(), terminal: null }, 1, "no_controlling_terminal"],
    ["a terminal whose foreground group is another", { ...virtualConsoleWorld(), callerPgid: 1 }, 1, "not_foreground"],
    ["an agent session marker", { ...virtualConsoleWorld(), env: { PI_CODING_AGENT: "1" } }, 2, "agent_marker"],
    [
      "a platform with no executable identity",
      { ...virtualConsoleWorld(), identityPlatform: null },
      3,
      "platform_unsupported",
    ],
  ] as const)
    test(`#given ${given} #when use runs #then the terminal check refuses it (${reason}) and nothing is read or recorded`, async () => {
      const memory = await memoryWith({ a: { account: "acct", files: 3 } })
      // Signed out: had the context been read first, the answer would be signed_out.
      const answer = await rootOver(memory, { terminal: world, signedOut: true }).sync.ownership.use({ files: 3 })
      expect(answer).toMatchObject({ kind: "error", error: { code: "sender_not_allowed", details: { step, reason } } })
      expect(await decision(memory.repo("a"))).toBeNull()
    })

  test("#given a platform where the terminal check admits no terminal #when use runs #then the refusal says use is not available on this platform yet", async () => {
    const memory = await memoryWith({ a: { account: "acct", files: 3 } })
    const answer = await rootOver(memory, {
      terminal: { ...virtualConsoleWorld(), identityPlatform: null },
    }).sync.ownership.use({
      files: 3,
    })
    expect(answer).toMatchObject({
      kind: "error",
      error: { code: "sender_not_allowed", details: { reason: "platform_unsupported" } },
    })
    if (answer.kind !== "error") throw new Error("expected a refusal")
    expect(answer.error.message).toContain("not available on this platform yet")
    expect(answer.error.next_action).toContain("set it aside")
  })

  // Security contract (the security owner's ruling on #15644): a person refused at an unlisted terminal is told which
  // terminals this device admits, so the refusal names every admitted emulator and the desktop app.
  test("#given a terminal the list does not admit #when use runs #then the refusal names the admitted terminals and the desktop app", async () => {
    const memory = await memoryWith({ a: { account: "acct", files: 3 } })
    const answer = await rootOver(memory, { terminal: listedEmulatorWorld() }).sync.ownership.use({ files: 3 })
    expect(answer).toMatchObject({
      kind: "error",
      error: { code: "sender_not_allowed", details: { reason: "holder_unlisted", holder_class: "unlisted" } },
    })
    if (answer.kind !== "error") throw new Error("expected a refusal")
    for (const host of ["Alacritty", "kitty", "GNOME Terminal", "xterm", "Terminal", "Ghostty", "desktop app"])
      expect(answer.error.next_action).toContain(host)
    // The one list recover names too (admitted-terminals.ts; sync-cli-recover.test.ts asserts the same constant).
    expect(answer.error.next_action).toContain(ADMITTED_TERMINAL_HOSTS)
    expect(await decision(memory.repo("a"))).toBeNull()
  })

  for (const principal of [
    { kind: "session", session_id: "s-1" },
    { kind: "connector", binding: "b-1" },
    { kind: "service" },
  ] as const)
    test(`#given a ${principal.kind} root #when use runs #then the boundary refuses it and records nothing`, async () => {
      const memory = await memoryWith({ a: { account: "acct", files: 3 } })
      expect(await rootOver(memory, { principal }).sync.ownership.use({ files: 3 })).toMatchObject({
        kind: "error",
        error: { code: "sender_not_allowed" },
      })
      expect(await decision(memory.repo("a"))).toBeNull()
    })
})

describe("a named repo is only ever one of this device's memory repositories", () => {
  async function forged(account = "acct"): Promise<string> {
    const outside = join(await temporaryHome(), "forged")
    await mkdir(join(outside, ".git"), { recursive: true })
    await writeFile(join(outside, ".git", UNDECIDED_FILE), JSON.stringify({ account, files: 3, at: 1 }))
    return outside
  }

  test("#given a directory outside the memory root with a notice naming this account #when setAside, use and list name it #then each answers not_found and nothing is written there", async () => {
    const memory = await memoryWith({ a: { account: "acct", files: 3 } })
    const outside = await forged()
    const root = rootOver(memory)
    for (const answer of [
      await root.sync.ownership.setAside({ repo: outside }),
      await root.sync.ownership.use({ repo: outside, files: 3 }),
      await root.sync.ownership.list({ repo: outside }),
    ])
      expect(answer).toMatchObject({ kind: "error", error: { code: "not_found" } })
    expect(await decision(outside)).toBeNull()
  })

  test("#given a symlink inside the memory root that points outside it #when setAside names it or runs unnamed #then it answers not_found, list skips it, and nothing is written", async () => {
    const memory = await memoryWith({})
    const outside = await forged()
    await mkdir(join(memory.root, "agents", "x"), { recursive: true })
    await symlink(outside, memory.repo("x"))
    const root = rootOver(memory)
    for (const answer of [
      await root.sync.ownership.setAside({ repo: memory.repo("x") }),
      await root.sync.ownership.setAside({}),
    ])
      expect(answer).toMatchObject({ kind: "error", error: { code: "not_found" } })
    expect(await root.sync.ownership.list({})).toEqual({ kind: "ok", value: { waiting: [] } })
    expect(await decision(outside)).toBeNull()
  })

  test("#given a sibling of the agents directory whose name extends it (agents2) #when setAside and list name a repo there #then each answers not_found and nothing is written", async () => {
    const memory = await memoryWith({ a: { account: "acct", files: 3 } })
    const sibling = join(memory.root, "agents2", "x", "repo")
    await mkdir(join(sibling, ".git"), { recursive: true })
    await writeFile(join(sibling, ".git", UNDECIDED_FILE), JSON.stringify({ account: "acct", files: 3, at: 1 }))
    const root = rootOver(memory)
    for (const answer of [
      await root.sync.ownership.setAside({ repo: sibling }),
      await root.sync.ownership.list({ repo: sibling }),
    ])
      expect(answer).toMatchObject({ kind: "error", error: { code: "not_found" } })
    expect(await decision(sibling)).toBeNull()
  })

  test("#given a memory repository whose .git is a symlink to a directory outside #when setAside names it or runs unnamed, and list runs #then it is refused, never listed, and nothing is written outside", async () => {
    const memory = await memoryWith({})
    const outside = await forged()
    await mkdir(memory.repo("x"), { recursive: true })
    await symlink(join(outside, ".git"), join(memory.repo("x"), ".git"), "junction")
    const root = rootOver(memory)
    for (const answer of [
      await root.sync.ownership.setAside({ repo: memory.repo("x") }),
      await root.sync.ownership.setAside({}),
      await root.sync.ownership.list({ repo: memory.repo("x") }),
    ])
      expect(answer).toMatchObject({ kind: "error", error: { code: "not_found" } })
    expect(await root.sync.ownership.list({})).toEqual({ kind: "ok", value: { waiting: [] } })
    expect(await decision(outside)).toBeNull()
  })

  test("#given a memory repository whose notice file is a symlink to a notice outside #when list and setAside run #then the outside notice is never read as this repository's", async () => {
    const memory = await memoryWith({})
    const outside = await forged()
    await mkdir(join(memory.repo("x"), ".git"), { recursive: true })
    await symlink(join(outside, ".git", UNDECIDED_FILE), join(memory.repo("x"), ".git", UNDECIDED_FILE))
    const root = rootOver(memory)
    expect(await root.sync.ownership.list({})).toEqual({ kind: "ok", value: { waiting: [] } })
    for (const answer of [
      await root.sync.ownership.list({ repo: memory.repo("x") }),
      await root.sync.ownership.setAside({ repo: memory.repo("x") }),
      await root.sync.ownership.setAside({}),
    ])
      expect(answer).toMatchObject({ kind: "error", error: { code: "not_found" } })
    expect(await decision(memory.repo("x"))).toBeNull()
  })

  // The check and the use are separate steps: a repository swapped for a symlink between them must not take the decision.
  for (const [given, swap] of [
    [
      "the repository directory",
      async (memory: Memory, outside: string) => {
        await rename(memory.repo("a"), join(memory.root, "moved"))
        await symlink(outside, memory.repo("a"), "junction")
      },
    ],
    [
      "its .git directory",
      async (memory: Memory, outside: string) => {
        await rename(join(memory.repo("a"), ".git"), join(memory.root, "moved-git"))
        await symlink(join(outside, ".git"), join(memory.repo("a"), ".git"), "junction")
      },
    ],
  ] as const)
    test(`#given ${given} is swapped for a symlink to outside after the repository was resolved #when the decision is read and written #then both refuse and nothing is written outside`, async () => {
      const memory = await memoryWith({ a: { account: "acct", files: 3 } })
      const outside = await forged()
      const ownership = deviceOwnership(memory.root)
      const resolved = await ownership.repoAt(memory.repo("a"))
      if (resolved === null) throw new Error("expected the memory repository to resolve")
      await swap(memory, outside)
      await expect(ownership.waitingAt(resolved, "acct")).rejects.toThrow()
      await expect(ownership.decide(resolved, "acct", "set_aside", 0)).rejects.toThrow()
      expect(await decision(outside)).toBeNull()
    })

  // Platform contract: containment is decided on path segments with each platform's own comparison (Windows: drive
  // letters and case-insensitive names), never on a string prefix, so the decision holds where the test cannot run.
  test("#given the agents directory #when a candidate is judged on each platform's path rules #then only <agents>/<id>/repo is contained", () => {
    for (const [p, foldCase, agents, inside, outside] of [
      // Linux: case-sensitive.
      [
        posix,
        false,
        "/m/agents",
        ["/m/agents/x/repo"],
        [
          "/m/agents2/x/repo",
          "/m/agents/x/repo2",
          "/m/agents/repo",
          "/m/agents/x/y/repo",
          "/repo",
          "/m/agents",
          "/m/agents/x/REPO",
          "/m/AGENTS/x/repo",
        ],
      ],
      // macOS: posix paths on a case-insensitive volume.
      [
        posix,
        true,
        "/private/var/m/agents",
        ["/private/var/m/agents/x/repo", "/private/var/m/AGENTS/x/Repo"],
        ["/private/var/m/agents2/x/repo", "/private/var/m/agents/x/repo2", "/var/m/agents/x/repo", "/repo"],
      ],
      [
        win32,
        true,
        "C:\\Users\\runneradmin\\m\\agents",
        ["C:\\Users\\runneradmin\\m\\agents\\x\\repo", "c:\\USERS\\RunnerAdmin\\M\\Agents\\x\\Repo"],
        [
          "C:\\Users\\runneradmin\\m\\agents2\\x\\repo",
          "C:\\Users\\runneradmin\\m\\agents\\x\\repo2",
          "D:\\repo",
          "D:\\x\\repo",
          "\\\\server\\share\\repo",
          "C:\\Users\\runneradmin\\m\\agents",
        ],
      ],
    ] as const) {
      for (const candidate of inside)
        expect([candidate, memoryRepoWithin(agents, candidate, p, foldCase)]).toEqual([candidate, true])
      for (const candidate of outside)
        expect([candidate, memoryRepoWithin(agents, candidate, p, foldCase)]).toEqual([candidate, false])
    }
  })

  // Platform-specific, so skipped elsewhere: only a case-insensitive macOS volume lets another case spelling reach the
  // repository at all (on Linux it names no directory). Whatever realpath does with that case, the answer is the one
  // canonical spelling or a refusal, never a second name for the same repository.
  test.skipIf(process.platform !== "darwin")(
    "#given a case-insensitive macOS volume #when a repo is named in another case #then it is answered by its one canonical spelling or refused",
    async () => {
      const memory = await memoryWith({ x: { account: "acct", files: 2 } })
      const root = rootOver(memory)
      for (const spelled of [
        join(memory.root, "AGENTS", "x", "REPO"),
        join(memory.root, "agents", "X", "repo"),
        join(memory.root, "agents", "x", "Repo"),
      ]) {
        expect([null, memory.canonical("x")]).toContain(await deviceOwnership(memory.root).repoAt(spelled))
        const listed = await root.sync.ownership.list({ repo: spelled })
        if (listed.kind === "ok") expect(listed.value).toEqual({ waiting: [{ repo: memory.canonical("x"), files: 2 }] })
        else expect(listed).toMatchObject({ kind: "error", error: { code: "not_found" } })
      }
    },
  )

  test("#given a path with .. segments that leaves the memory root #when setAside names it #then it answers not_found", async () => {
    const memory = await memoryWith({ a: { account: "acct", files: 3 } })
    const outside = await forged()
    const climbing = join(memory.repo("a"), "..", "..", "..", "..", outside)
    expect(await rootOver(memory).sync.ownership.setAside({ repo: climbing })).toMatchObject({
      kind: "error",
      error: { code: "not_found" },
    })
    expect(await decision(outside)).toBeNull()
  })

  test("#given a symlink from outside that points at a memory repository #when setAside names it #then the decision is recorded for that repository", async () => {
    const memory = await memoryWith({ a: { account: "acct", files: 3 } })
    const link = join(await temporaryHome(), "link")
    await symlink(memory.repo("a"), link)
    expect(await rootOver(memory).sync.ownership.setAside({ repo: link })).toMatchObject({
      kind: "ok",
      value: { recorded: "set_aside" },
    })
    expect(await decision(memory.repo("a"))).toEqual({ account: "acct", decision: "set_aside", files: 0 })
  })
})
