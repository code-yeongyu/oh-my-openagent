import { afterAll, describe, expect, test } from "bun:test"

import { AccountHttpError } from "../../memory-core/src/sync/account/index.ts"
import { removeWorldStateDirs, verified } from "../../memory-core/src/sync/recovery/testing/world.test-support"
import { holdWrites } from "../../memory-core/src/sync/recovery/write-hold.ts"
import { assembleOmoSdk } from "../../omo-senpi/src/components/omo-sdk/assembly.ts"
import type { OmoPrincipal } from "../../omo-senpi/src/components/omo-sdk/contract/principal.ts"
import { classifyTerminal } from "../../omo-senpi/src/components/omo-sdk/terminal-check/check"
import {
  listedEmulatorWorld,
  node,
  rootFile,
  terminalPorts,
  virtualConsoleWorld,
  type World,
} from "../../omo-senpi/src/components/omo-sdk/terminal-check/fake.test-support"
import { TERMINAL_HOSTS } from "../../omo-senpi/src/components/omo-sdk/terminal-check/hosts"
import { createSyncCore, type SyncCorePorts } from "../sdk-sync-core"
import { deviceRecovery } from "../sdk-sync-recover"
import { ENROLLED, recoverWorld, typing, words } from "./sync-cli-recover.test-support"

afterAll(removeWorldStateDirs)

const unused = (): never => {
  throw new Error("not used by this case")
}

type Options = {
  readonly principal?: OmoPrincipal
  readonly terminal?: World | "throws"
  readonly confirm?: boolean
  readonly typed?: readonly string[]
  readonly plain?: boolean
  readonly pairing?: Record<string, unknown>
  /** A write hold already on record for this account, holding this credential id. */
  readonly heldCredential?: string
  readonly signal?: AbortSignal
}

async function recoverWith(options: Options = {}) {
  const contexts = { count: 0 }
  const confirms = { count: 0, asked: [] as unknown[] }
  const { world, pinDir, context } = await recoverWorld({
    contexts,
    ...(options.plain === true ? { plain: true } : {}),
    ...(options.pairing === undefined ? {} : { pairing: options.pairing }),
  })
  if (options.heldCredential !== undefined) await holdWrites(pinDir, world.account, options.heldCredential)
  const phraseTerminal = typing(options.typed ?? [])
  const terminal = options.terminal ?? virtualConsoleWorld()
  const ports: SyncCorePorts = {
    context,
    engineStatus: unused,
    keptBack: unused,
    ownership: { waiting: unused, waitingAt: unused, repoAt: unused, decide: unused },
    cwd: "/work",
    terminal: async () =>
      terminal === "throws" ? unused() : classifyTerminal(terminalPorts(terminal), TERMINAL_HOSTS),
    recovery: deviceRecovery(phraseTerminal.open),
    enabling: unused,
    approving: { clock: { now: unused }, run: unused, schedule: unused },
    retiring: unused,
  }
  const root = assembleOmoSdk(
    {
      env: { OMO_SERVICE_API_URL: "https://accounts.example.test" },
      cwd: "/work",
      ...(options.principal === undefined ? {} : { principal: options.principal }),
    },
    { cores: { sync: async () => createSyncCore(ports) } },
  )
  const answer = await root.sync.recover({
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    confirm: async (question) => {
      confirms.count += 1
      confirms.asked.push(question)
      return options.confirm ?? true
    },
  })
  return { answer, world, contexts, confirms, terminal: phraseTerminal }
}

const joined = async (world: Awaited<ReturnType<typeof recoverWorld>>["world"]) =>
  (await verified(world, world.owner)).received.some((record) => record.body.kind === "recovery-join")

describe("sync.recover", () => {
  test("#given the enrolled phrase typed at an admitted terminal #when recover runs #then the device recovers, joins and sync is on, and no word of the phrase is answered", async () => {
    const r = await recoverWith({ typed: [ENROLLED.join(" ")] })
    expect(r.answer).toEqual({ kind: "ok", value: { recovered: true, sync: "on", writable: true } })
    expect(r.confirms.asked).toEqual([{ account: r.world.account }])
    expect(await joined(r.world)).toBe(true)
    expect(
      ENROLLED.filter((word) =>
        JSON.stringify(r.answer)
          .split(/[^a-z]+/u)
          .includes(word),
      ),
    ).toEqual([])
  })

  test("#given recovery succeeds but the service refuses to turn sync on #when recover runs #then it answers recovered with sync off and a closed reason", async () => {
    const r = await recoverWith({
      typed: [ENROLLED.join(" ")],
      pairing: {
        setAccountSync: async () => {
          throw new AccountHttpError("switch_refused", 409)
        },
      },
    })
    expect(r.answer).toEqual({
      kind: "ok",
      value: { recovered: true, sync: "off", writable: true, sync_reason: "server_refused" },
    })
  })

  // Conductor's read of #15601: a refusal flags a write hold on record as a boolean and never describes the hold, so a
  // canary stored in the hold's own record reaches no part of the answer.
  test("#given a write hold on record whose stored credential id is a canary #when recover is refused #then it answers held_writes true and the canary appears nowhere", async () => {
    const canary = "CANARY-hold-7f3e9a"
    const r = await recoverWith({ plain: true, heldCredential: canary })
    expect(r.answer).toMatchObject({
      kind: "error",
      error: { code: "not_found", details: { recovery: "no-recovery-key", held_writes: true } },
    })
    expect(JSON.stringify(r.answer)).not.toContain(canary)
  })

  // The parity table marks signal inert (PORT_CONTEXT): a live signal that never aborts changes nothing the core does.
  test("#given a live caller signal that never aborts #when recover runs #then it answers exactly as with no signal", async () => {
    const plain = await recoverWith({ typed: [ENROLLED.join(" ")] })
    const signalled = await recoverWith({ typed: [ENROLLED.join(" ")], signal: new AbortController().signal })
    expect(signalled.answer).toEqual(plain.answer)
    expect(signalled.answer).toEqual({ kind: "ok", value: { recovered: true, sync: "on", writable: true } })
  })

  test("#given the person declines at confirm #when recover runs #then it answers cancelled, the phrase terminal never opens and nothing joins", async () => {
    const r = await recoverWith({ confirm: false, typed: [ENROLLED.join(" ")] })
    expect(r.answer).toMatchObject({ kind: "error", error: { code: "cancelled" } })
    expect(r.terminal.opened()).toBe(0)
    expect(await joined(r.world)).toBe(false)
  })

  test("#given an account whose only recovery key is a passkey #when recover runs #then it answers not_found naming no recovery phrase", async () => {
    const r = await recoverWith({ plain: true })
    expect(r.answer).toMatchObject({
      kind: "error",
      error: { code: "not_found", details: { reason: "no_recovery_phrase" } },
    })
  })

  test("#given a valid phrase this account never enrolled, typed three times #when recover runs #then it answers conflict (history_incomplete) and nothing joins", async () => {
    const unenrolled = words(99).join(" ")
    const r = await recoverWith({ typed: [unenrolled, unenrolled, unenrolled] })
    expect(r.answer).toMatchObject({
      kind: "error",
      error: { code: "conflict", details: { reason: "history_incomplete", recovery: "history-incomplete" } },
    })
    expect(await joined(r.world)).toBe(false)
  })

  // Security design 5.2 through the A1d check: each refusal answers before the signed-in context is read, before
  // confirm is asked and before the phrase terminal opens.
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
    [
      // #15649 lists Linux hosts, so a multiplexer is a holder the list does not admit; an SDK root is never held.
      "a tmux pane on Linux (no rollout hold for an SDK root)",
      { ...listedEmulatorWorld(), holders: [node(3000, rootFile("/usr/bin/tmux"))] },
      3,
      "holder_unlisted",
    ],
  ] as const)
    test(`#given ${given} #when recover runs #then the terminal check refuses it (${reason}) before anything is read or asked`, async () => {
      const r = await recoverWith({ terminal: world, typed: [ENROLLED.join(" ")] })
      expect(r.answer).toMatchObject({
        kind: "error",
        error: { code: "sender_not_allowed", details: { step, reason } },
      })
      expect(r.contexts.count).toBe(0)
      expect(r.confirms.count).toBe(0)
      expect(r.terminal.opened()).toBe(0)
    })

  test("#given a terminal check that throws #when recover runs #then it answers internal_error and nothing is read or asked", async () => {
    const r = await recoverWith({ terminal: "throws" })
    expect(r.answer).toMatchObject({ kind: "error", error: { code: "internal_error" } })
    expect(r.contexts.count).toBe(0)
    expect(r.confirms.count).toBe(0)
  })

  for (const principal of [
    { kind: "session", session_id: "s-1" },
    { kind: "connector", binding: "b-1" },
    { kind: "service" },
  ] as const)
    test(`#given a ${principal.kind} root #when recover runs #then the boundary refuses it before anything is read`, async () => {
      const r = await recoverWith({ principal, typed: [ENROLLED.join(" ")] })
      expect(r.answer).toMatchObject({ kind: "error", error: { code: "sender_not_allowed" } })
      expect(r.contexts.count).toBe(0)
      expect(r.terminal.opened()).toBe(0)
    })
})
