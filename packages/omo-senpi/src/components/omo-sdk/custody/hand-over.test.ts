import { describe, expect, test } from "bun:test"

import type { CustodyLog } from "@oh-my-opencode/account-core/calls/custody-log"
import { EMULATOR, confirmWorld, listedEmulatorWorld, terminalPorts } from "../terminal-check/fake.test-support"
import { TERMINAL_HOSTS, type TerminalHosts } from "../terminal-check/hosts"
import { custodyHandOver, type TerminalSeams } from "./hand-over"

// The custody row's hand-over over the real terminal check (security design 5.2), driven through fake seams so nothing
// prompts. LEAD ruling (2026-11-30): terminal-only until a peer verifier exists (#15761); a peer request touches nothing.

const CANARY = { access: "CANARY-handover-access", refresh: "CANARY-handover-refresh", key: "CANARY-handover-key" }
const STORED = {
  device: { id: "dev-1", name: "laptop" },
  accessToken: CANARY.access,
  accessTokenExpiresAt: "2026-12-31T00:00:00.000Z",
  refreshToken: CANARY.refresh,
  signingPrivateKey: CANARY.key,
  sealingPrivateKey: CANARY.key,
}
const HOSTS: TerminalHosts = {
  ...TERMINAL_HOSTS,
  admitted: [{ kind: "linux_file", path: EMULATOR.kind === "linux_file" ? EMULATOR.path : "" }],
}

function recordingCustody(records: string[]): CustodyLog {
  return {
    begin: async (capability) => {
      records.push(`began ${capability}`)
      return {
        recorded: true,
        end: async (outcome, code) => {
          records.push(`ended ${outcome}${code === undefined ? "" : ` ${code}`}`)
          return true
        },
      }
    },
    refused: async (capability, code) => {
      records.push(`refused ${capability} ${code}`)
      return true
    },
  }
}

describe("the custody row's hand-over", () => {
  test("#given an admitted terminal and the code typed back #then the secret reaches the display only, never the answer or the custody log", async () => {
    const records: string[] = []
    const shown = confirmWorld({ answers: ["493817", ""] })
    const seams: TerminalSeams = {
      ports: async () => terminalPorts(listedEmulatorWorld()),
      hosts: HOSTS,
      open: () => ({ ports: shown.ports, close: () => undefined }),
    }
    const answer = await custodyHandOver({
      env: {},
      store: { read: async () => STORED as never },
      custody: recordingCustody(records),
      input: { what: "stored_credential", destination: { kind: "terminal" } },
      terminal: seams,
    })
    expect(answer).toMatchObject({
      kind: "ok",
      value: { delivered: true, device: { id: "dev-1" }, destination: { kind: "terminal", tty: "/dev/pts/7" } },
    })
    expect(shown.written()).toContain(CANARY.refresh)
    const elsewhere = JSON.stringify({ answer, records })
    for (const canary of Object.values(CANARY)) expect(elsewhere).not.toContain(canary)
    expect(records).toEqual(["began account.credentials.handOver", "ended ok"])
  })

  test("#given a terminal the check refuses #then the controlling terminal is never opened and the store never read", async () => {
    const records: string[] = []
    let opened = 0
    const answer = await custodyHandOver({
      env: {},
      store: {
        read: async () => {
          throw new Error("a refused terminal never reads the store")
        },
      },
      custody: recordingCustody(records),
      input: { what: "stored_credential", destination: { kind: "terminal" } },
      terminal: {
        ports: async () => terminalPorts(listedEmulatorWorld()),
        hosts: { ...TERMINAL_HOSTS, admitted: [] },
        open: () => {
          opened += 1
          return null
        },
      },
    })
    expect(answer).toMatchObject({ kind: "error", error: { code: "sender_not_allowed" } })
    expect(opened).toBe(0)
    expect(records).toEqual(["refused account.credentials.handOver terminal_not_admitted"])
  })

  test("#given an admitted terminal and no controlling terminal to open #then it refuses at step 1 and reads nothing", async () => {
    const records: string[] = []
    const answer = await custodyHandOver({
      env: {},
      store: {
        read: async () => {
          throw new Error("no terminal, no store read")
        },
      },
      custody: recordingCustody(records),
      input: { what: "stored_credential", destination: { kind: "terminal" } },
      terminal: { ports: async () => terminalPorts(listedEmulatorWorld()), hosts: HOSTS, open: () => null },
    })
    expect(answer).toMatchObject({
      kind: "error",
      error: { code: "sender_not_allowed", details: { step: 1, reason: "no_controlling_terminal" } },
    })
    expect(records).toEqual(["refused account.credentials.handOver terminal_not_admitted"])
  })

  test("#given a peer destination #then it is refused no_peer_verifier and no seam or port is touched", async () => {
    const calls: string[] = []
    const answer = await custodyHandOver({
      env: {},
      store: {
        read: async () => {
          calls.push("store.read")
          return null
        },
      },
      custody: {
        begin: async (capability) => {
          calls.push(`custody.begin ${capability}`)
          return { recorded: true, end: async () => true }
        },
        refused: async (capability, code) => {
          calls.push(`custody.refused ${capability} ${code}`)
          return true
        },
      },
      input: { what: "stored_credential", destination: { kind: "peer", pid: 777, started_at: "boot:1:2000" } },
      terminal: {
        ports: async () => {
          calls.push("terminal.ports")
          return terminalPorts(listedEmulatorWorld())
        },
        hosts: HOSTS,
        open: () => {
          calls.push("terminal.open")
          return null
        },
      },
    })
    expect(answer).toMatchObject({
      kind: "error",
      error: { code: "sender_not_allowed", details: { destination: "peer", reason: "no_peer_verifier" } },
    })
    expect(calls).toEqual(["custody.refused account.credentials.handOver peer_not_admitted"])
  })
})
