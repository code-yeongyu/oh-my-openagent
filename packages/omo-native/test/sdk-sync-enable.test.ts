import { describe, expect, test } from "bun:test"

import type { AccountHttp, PairingHttp } from "../../memory-core/src/sync/account/index.ts"
import { createInMemoryDeviceKeyring } from "../../memory-core/src/sync/keyring-port"
import { assembleOmoSdk } from "../../omo-senpi/src/components/omo-sdk/assembly.ts"
import type { OmoPrincipal } from "../../omo-senpi/src/components/omo-sdk/contract/principal.ts"
import { classifyTerminal } from "../../omo-senpi/src/components/omo-sdk/terminal-check/check"
import {
  terminalPorts,
  virtualConsoleWorld,
  type World,
} from "../../omo-senpi/src/components/omo-sdk/terminal-check/fake.test-support"
import { TERMINAL_HOSTS } from "../../omo-senpi/src/components/omo-sdk/terminal-check/hosts"
import { createSyncCore, type SyncCorePorts } from "../sdk-sync-core"
import type { EnableRun } from "../sdk-sync-enable"
import type { SyncContext } from "../sync-context"

const unused = (): never => {
  throw new Error("not used by this case")
}

const context: SyncContext = {
  account: "acct",
  serviceDeviceId: "dev_svc",
  keyring: createInMemoryDeviceKeyring("p"),
  pinDir: "/pins",
  chain: {} as AccountHttp,
  pairing: {} as PairingHttp,
  authority: { signal: new AbortController().signal, admit: <T>(dispatch: () => T): T => dispatch() },
  accountEmail: async () => "person@example.test",
}

type Options = {
  readonly principal?: OmoPrincipal
  readonly terminal?: World | "throws"
  readonly confirm?: boolean
  readonly run?: EnableRun
  readonly codes?: readonly string[]
}

async function enableWith(options: Options = {}) {
  const calls = { contexts: 0, enabling: 0, confirms: [] as unknown[], codes: [] as string[] }
  const terminal = options.terminal ?? virtualConsoleWorld()
  const ports: SyncCorePorts = {
    context: async () => {
      calls.contexts += 1
      return context
    },
    engineStatus: unused,
    keptBack: unused,
    ownership: { waiting: unused, waitingAt: unused, repoAt: unused, decide: unused },
    cwd: "/work",
    terminal: async () =>
      terminal === "throws" ? unused() : classifyTerminal(terminalPorts(terminal), TERMINAL_HOSTS),
    recovery: unused,
    approving: { clock: { now: unused }, run: unused, schedule: unused },
    retiring: unused,
    enabling: async (_context, onCode) => {
      calls.enabling += 1
      for (const code of options.codes ?? []) await onCode(code)
      return options.run ?? { stage: "joined", via: "genesis", notice: {} }
    },
  }
  const root = assembleOmoSdk(
    {
      env: { OMO_SERVICE_API_URL: "https://accounts.example.test" },
      cwd: "/work",
      ...(options.principal === undefined ? {} : { principal: options.principal }),
    },
    { cores: { sync: async () => createSyncCore(ports) } },
  )
  const answer = await root.sync.enable({
    confirm: async (question) => {
      calls.confirms.push(question)
      return options.confirm ?? true
    },
    onCode: async (code) => {
      calls.codes.push(code)
    },
  })
  return { answer, calls }
}

describe("sync.enable", () => {
  test("#given an admitted terminal and a ceremony that pins this device #when enable runs #then it answers enabled with the history unchanged, after confirming the account by its email", async () => {
    const r = await enableWith()
    expect(r.answer).toEqual({ kind: "ok", value: { enabled: true, history: "unchanged" } })
    expect(r.calls.confirms).toEqual([{ account: "person@example.test" }])
  })

  test("#given a device that must join #when the ceremony shows a code #then the caller receives it to compare", async () => {
    const r = await enableWith({ codes: ["123456"], run: { stage: "joined", via: "join", notice: {} } })
    expect(r.calls.codes).toEqual(["123456"])
    expect(r.answer).toEqual({ kind: "ok", value: { enabled: true, history: "unchanged" } })
  })

  for (const [given, run, history] of [
    [
      "a new history replacing the one this device held",
      { stage: "joined", via: "genesis", notice: { rootChanged: true } },
      "created",
    ],
    [
      "a joined history different from the one this device held",
      { stage: "joined", via: "join", notice: { rootChanged: true } },
      "changed",
    ],
  ] as const)
    test(`#given ${given} #when enable runs #then the history is ${history}`, async () => {
      expect((await enableWith({ run })).answer).toEqual({ kind: "ok", value: { enabled: true, history } })
    })

  test("#given retired pins that could not be read #when enable runs #then sync is on with history unchecked and a closed reason, never the errno text", async () => {
    const denied = await enableWith({
      run: { stage: "joined", via: "genesis", notice: { rootCheck: { kind: "skipped", reason: "EACCES" } } },
    })
    expect(denied.answer).toEqual({
      kind: "ok",
      value: { enabled: true, history: "unchecked", check_reason: "permission_denied" },
    })
    const other = await enableWith({
      run: { stage: "joined", via: "genesis", notice: { rootCheck: { kind: "skipped", reason: "EIO" } } },
    })
    expect(other.answer).toMatchObject({ kind: "ok", value: { check_reason: "read_failed" } })
  })

  test("#given the person declines at confirm #when enable runs #then it answers cancelled and the ceremony never starts", async () => {
    const r = await enableWith({ confirm: false })
    expect(r.answer).toMatchObject({ kind: "error", error: { code: "cancelled" } })
    expect(r.calls.enabling).toBe(0)
  })

  test("#given a void notice the person did not confirm #when enable runs #then it answers cancelled with that reason", async () => {
    expect((await enableWith({ run: { stage: "notice_declined" } })).answer).toMatchObject({
      kind: "error",
      error: { code: "cancelled", details: { reason: "notice_not_confirmed" } },
    })
  })

  test("#given a join request that expired #when enable runs #then it answers approval_expired", async () => {
    expect((await enableWith({ run: { stage: "join", outcome: { kind: "expired" } } })).answer).toMatchObject({
      kind: "error",
      error: { code: "approval_expired" },
    })
  })

  test("#given a join refused for a reason the core does not know #when enable runs #then it answers approval_denied without echoing that reason", async () => {
    const r = await enableWith({ run: { stage: "join", outcome: { kind: "refused", reason: "engine text 42" } } })
    expect(r.answer).toMatchObject({
      kind: "error",
      error: { code: "approval_denied", details: { reason: "refused" } },
    })
    expect(JSON.stringify(r.answer)).not.toContain("engine text 42")
  })

  test("#given another window mid recovery setup #when enable runs #then it answers conflict (ceremony_in_progress)", async () => {
    expect((await enableWith({ run: { stage: "enable", outcome: { kind: "in_progress" } } })).answer).toMatchObject({
      kind: "error",
      error: { code: "conflict", details: { reason: "ceremony_in_progress" } },
    })
  })

  // Security design 5.2 and the security owner's ruling (B11): each refusal answers before the signed-in context,
  // confirm, any join request or any phrase prompt.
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
    test(`#given ${given} #when enable runs #then it is refused (${reason}) before anything is read, asked or requested`, async () => {
      const r = await enableWith({ terminal: world })
      expect(r.answer).toMatchObject({
        kind: "error",
        error: { code: "sender_not_allowed", details: { step, reason } },
      })
      expect([r.calls.contexts, r.calls.confirms.length, r.calls.enabling]).toEqual([0, 0, 0])
    })

  test("#given a terminal check that throws #when enable runs #then it answers internal_error and nothing is read", async () => {
    const r = await enableWith({ terminal: "throws" })
    expect(r.answer).toMatchObject({ kind: "error", error: { code: "internal_error" } })
    expect([r.calls.contexts, r.calls.enabling]).toEqual([0, 0])
  })

  // The phrase line admits a script only where 5.2 admits the terminal (the LEAD's ruling on #15643).
  test("#given a script root on an admitted terminal #when enable runs #then the 5.2 check passes and the person confirms before the ceremony", async () => {
    const r = await enableWith({ principal: { kind: "script", uid: 501 } })
    expect(r.answer).toEqual({ kind: "ok", value: { enabled: true, history: "unchanged" } })
    expect([r.calls.confirms.length, r.calls.enabling]).toEqual([1, 1])
  })

  test("#given a script root with no admitted terminal #when enable runs #then it is refused before confirm, the context or any join", async () => {
    const r = await enableWith({
      principal: { kind: "script", uid: 501 },
      terminal: { ...virtualConsoleWorld(), terminal: null },
    })
    expect(r.answer).toMatchObject({
      kind: "error",
      error: { code: "sender_not_allowed", details: { step: 1, reason: "no_controlling_terminal" } },
    })
    expect([r.calls.contexts, r.calls.confirms.length, r.calls.enabling, r.calls.codes.length]).toEqual([0, 0, 0, 0])
  })

  for (const principal of [
    { kind: "session", session_id: "s-1" },
    { kind: "connector", binding: "b-1" },
    { kind: "service" },
  ] as const)
    test(`#given a ${principal.kind} root #when enable runs #then it is refused before confirm, the context or any join, with no service call or store write`, async () => {
      const r = await enableWith({ principal })
      expect(r.answer).toMatchObject({ kind: "error", error: { code: "sender_not_allowed" } })
      expect([r.calls.contexts, r.calls.confirms.length, r.calls.enabling, r.calls.codes.length]).toEqual([0, 0, 0, 0])
    })
})
