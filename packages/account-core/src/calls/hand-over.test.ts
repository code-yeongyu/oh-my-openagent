import { describe, expect, test } from "bun:test"

import type { Credentials } from "../protocol"
import type { CustodyLog } from "./custody-log"
import { accountHandOver, type HandOverDependencies } from "./hand-over"

// account.credentials.handOver (security design 5.2, slice A1d): the order is the security contract. For a terminal:
// classify (steps 1-3), the custody log's started record, the confirmation code (step 4), and only then the store is
// read; the value reaches the terminal once (step 5) and never the answer, a refusal or the log. A refusal at any step
// reads nothing. For a peer: the channel is opened and the peer verified before the store is read; a peer that fails
// verification gets nothing. These ports are structural, so this core imports no edition package (amendment 8).

const STORED = {
  accessToken: "access-canary",
  accessTokenExpiresAt: "2026-12-31T00:00:00.000Z",
  refreshToken: "refresh-canary",
  device: { id: "dev-a", name: "dev-a-name" },
} as Credentials

const DESTINATION = {
  kind: "terminal" as const,
  tty: "/dev/pts/3",
  session_id: 4242,
  leader_pid: 4242,
  leader_started_at: "boot:1:1000",
  host_identity: "linux:/usr/bin/alacritty",
  host_pid: 4100,
  host_started_at: "boot:1:900",
  uid: 1000,
}

type Script = {
  readonly classify?: "admitted" | "refused"
  readonly confirm?: "confirmed" | "refused"
  readonly stored?: Credentials | null
  readonly peer?: "verified" | "unverified"
}

function world(script: Script) {
  const order: string[] = []
  const shown: string[] = []
  const peerWrites: string[] = []
  const custody: CustodyLog = {
    begin: async (capability) => {
      order.push(`log.began ${capability}`)
      return {
        recorded: true,
        end: async (outcome) => {
          order.push(`log.ended ${JSON.stringify(outcome)}`)
          return true
        },
      }
    },
    refused: async (capability, code) => {
      order.push(`log.refused ${capability} ${code}`)
      return true
    },
  }
  const refusal = { admitted: false as const, code: "terminal_not_admitted" as const, step: 1 as const, reason: "x" }
  const deps: HandOverDependencies = {
    terminal: {
      classify: async () => {
        order.push("terminal.classify")
        return script.classify === "refused" ? refusal : { admitted: true, destination: DESTINATION }
      },
      confirm: async (admitted) => {
        order.push("terminal.confirm")
        return script.confirm === "refused"
          ? { ...refusal, step: 4 as const, reason: "code_wrong" }
          : { ...admitted, confirmed: true }
      },
      show: async (_confirmed, render) => {
        order.push("terminal.show")
        render((text) => void shown.push(text))
        return "acknowledged"
      },
    },
    peer: {
      open: async (peer) => {
        order.push(`peer.open ${peer.pid}`)
        return script.peer === "unverified"
          ? { verified: false, reason: "not_on_allowlist" }
          : {
              verified: true,
              identity: {
                kind: "peer",
                executable_identity: "omo-desktop",
                pid: peer.pid,
                started_at: peer.started_at,
                allowlist_entry: "omo-desktop",
              },
              write: async (text) => void peerWrites.push(text),
            }
      },
    },
    read: async () => {
      order.push("store.read")
      return script.stored === undefined ? STORED : script.stored
    },
    custody,
  }
  return { deps, order, shown, peerWrites }
}

const toTerminal = { what: "access_token", destination: { kind: "terminal" } } as const

describe("account.credentials.handOver's body", () => {
  test("#given an admitted terminal and the right code #then the order is classify, started, confirm, read, show, and the answer holds no value", async () => {
    const w = world({})
    const answer = await accountHandOver(w.deps, toTerminal)
    expect(w.order).toEqual([
      "terminal.classify",
      "log.began account.credentials.handOver",
      "terminal.confirm",
      "store.read",
      "terminal.show",
      expect.stringMatching(/^log\.ended /),
    ])
    expect(answer).toEqual({
      kind: "ok",
      value: {
        delivered: true,
        device: { id: "dev-a", name: "dev-a-name" },
        expires_at: "2026-12-31T00:00:00.000Z",
        destination: DESTINATION,
      },
    })
    expect(w.shown.join("")).toContain("access-canary")
    expect(JSON.stringify(answer)).not.toContain("canary")
    expect(w.order.join("\n")).not.toContain("canary")
  })

  test.each([
    ["a terminal", toTerminal],
    ["a verified peer", { what: "access_token", destination: { kind: "peer", pid: 77, started_at: "boot:1:77" } }],
  ] as const)(
    "#given %s and a terminal record that cannot be written after the delivery #then the answer is the delivery and no failed record is written",
    async (_name, input) => {
      const w = world({})
      const ended: string[] = []
      const deps: HandOverDependencies = {
        ...w.deps,
        custody: {
          ...w.deps.custody,
          begin: async () => ({
            recorded: true,
            end: async (outcome) => {
              ended.push(outcome)
              if (outcome === "ok") throw new Error("the log's disk is full")
              return true
            },
          }),
        },
      }
      expect(await accountHandOver(deps, input)).toMatchObject({ kind: "ok", value: { delivered: true } })
      expect(ended).toEqual(["ok"])
    },
  )

  test("#given a terminal the check refuses #then nothing is logged as started and the store is never read", async () => {
    const w = world({ classify: "refused" })
    const answer = await accountHandOver(w.deps, toTerminal)
    expect(answer).toMatchObject({ kind: "refused", code: "terminal_not_admitted", step: 1 })
    expect(w.order).toEqual(["terminal.classify", "log.refused account.credentials.handOver terminal_not_admitted"])
    expect(w.shown).toEqual([])
  })

  test("#given a wrong confirmation code #then the store is never read and nothing is shown", async () => {
    const w = world({ confirm: "refused" })
    const answer = await accountHandOver(w.deps, toTerminal)
    expect(answer).toMatchObject({ kind: "refused", code: "terminal_not_admitted", step: 4, reason: "code_wrong" })
    expect(w.order).not.toContain("store.read")
    expect(w.order).not.toContain("terminal.show")
    expect(w.shown).toEqual([])
  })

  test("#given no sign-in stored #then it answers signed_out after the code, with nothing shown", async () => {
    const w = world({ stored: null })
    const answer = await accountHandOver(w.deps, toTerminal)
    expect(answer).toEqual({ kind: "refused", code: "signed_out" })
    expect(w.order).not.toContain("terminal.show")
  })

  test("#given stored_credential to a terminal #then the whole record is shown once and the answer still holds no value", async () => {
    const w = world({})
    const answer = await accountHandOver(w.deps, { what: "stored_credential", destination: { kind: "terminal" } })
    expect(JSON.parse(w.shown.join(""))).toMatchObject({ refreshToken: "refresh-canary" })
    expect(JSON.stringify(answer)).not.toContain("canary")
  })

  test("#given a verified, listed peer #then the record goes to that channel only and the answer names the peer, not the value", async () => {
    const w = world({ peer: "verified" })
    const answer = await accountHandOver(w.deps, {
      what: "stored_credential",
      destination: { kind: "peer", pid: 777, started_at: "boot:1:2000" },
    })
    expect(w.order.indexOf("peer.open 777")).toBeLessThan(w.order.indexOf("store.read"))
    expect(w.order).not.toContain("terminal.classify")
    expect(w.peerWrites).toHaveLength(1)
    expect(JSON.parse(w.peerWrites[0] ?? "")).toMatchObject({ refreshToken: "refresh-canary" })
    expect(answer).toMatchObject({
      kind: "ok",
      value: { delivered: true, destination: { kind: "peer", pid: 777, executable_identity: "omo-desktop" } },
    })
    expect(JSON.stringify(answer)).not.toContain("canary")
  })

  test("#given a peer that fails verification #then it gets nothing and the store is never read", async () => {
    const w = world({ peer: "unverified" })
    const answer = await accountHandOver(w.deps, {
      what: "access_token",
      destination: { kind: "peer", pid: 777, started_at: "boot:1:2000" },
    })
    expect(answer).toMatchObject({ kind: "refused", code: "peer_not_admitted", reason: "not_on_allowlist" })
    expect(w.order).not.toContain("store.read")
    expect(w.peerWrites).toEqual([])
  })
})
