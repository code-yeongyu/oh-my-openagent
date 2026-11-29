import { afterAll, expect, test } from "bun:test"
import { removeWorldStateDirs, verified } from "../../memory-core/src/sync/recovery/testing/world.test-support"
import {
  listedEmulatorWorld,
  node,
  rootFile,
  terminalPorts,
  virtualConsoleWorld,
} from "../../omo-senpi/src/components/omo-sdk/terminal-check/fake.test-support"
import { EXIT_UNSUPPORTED_HERE } from "../sync-cli"
import { words, ENROLLED, typing, runRecover } from "./sync-cli-recover.test-support"

afterAll(removeWorldStateDirs)

for (const marker of ["PI_CODING_AGENT", "AI_AGENT", "CI"] as const) {
  test(`#given ${marker} is set (even empty) #when omo sync recover runs #then it refuses with exit 2 before loading the signed-in context or opening the terminal`, async () => {
    const terminal = typing([ENROLLED.join(" ")])
    const contexts = { count: 0 }
    const r = await runRecover({ env: { [marker]: "" }, terminal: terminal.open }, { contexts })
    expect(contexts.count).toBe(0)
    expect(r.exit).toBe(EXIT_UNSUPPORTED_HERE)
    expect(r.err).toContain("Run `omo sync recover` yourself in a terminal.")
    expect(terminal.opened()).toBe(0)
  })
}

test("#given no controlling terminal #when omo sync recover runs #then it refuses with exit 2 before loading the signed-in context or opening any terminal", async () => {
  const terminal = typing([ENROLLED.join(" ")])
  const contexts = { count: 0 }
  const r = await runRecover({ terminal: terminal.open, terminalAvailable: () => false }, { contexts })
  expect(contexts.count).toBe(0)
  expect(r.exit).toBe(EXIT_UNSUPPORTED_HERE)
  expect(terminal.opened()).toBe(0)
})

test("#given the enrolled phrase typed at the terminal #when omo sync recover runs #then the device recovers through the anchored path and joins", async () => {
  const terminal = typing([ENROLLED.join(" ")])
  const r = await runRecover({ terminal: terminal.open })
  expect(r.exit).toBe(0)
  expect(r.out.join("\n")).toContain("recovered")
  const joined = (await verified(r.world, r.world.owner)).received.some(
    (record) => record.body.kind === "recovery-join",
  )
  expect(joined).toBe(true)
  expect(
    ENROLLED.filter((word) =>
      [...r.out, ...r.err]
        .join(" ")
        .split(/[^a-z]+/u)
        .includes(word),
    ),
  ).toEqual([])
})

test("#given a mistyped phrase then a cancel #when omo sync recover runs #then the terminal asks again with the typo reason and the command ends cancelled", async () => {
  const typo = [...ENROLLED.slice(0, 23), ENROLLED[23] === "zoo" ? "abandon" : "zoo"].join(" ")
  const terminal = typing([typo])
  const r = await runRecover({ terminal: terminal.open })
  expect(r.exit).toBe(1)
  expect(terminal.written.join("")).toContain("check for a typo")
  expect(r.err.join("\n")).toContain("cancelled")
})

test("#given a valid phrase this account never enrolled #when omo sync recover runs #then it refuses as history-incomplete and nothing joins", async () => {
  const terminal = typing([words(99).join(" ")])
  const r = await runRecover({ terminal: terminal.open })
  expect(r.exit).toBe(1)
  expect(r.err.join("\n")).toContain("history looks incomplete")
  const joined = (await verified(r.world, r.world.owner)).received.some(
    (record) => record.body.kind === "recovery-join",
  )
  expect(joined).toBe(false)
})

test("#given an account whose only recovery key is a passkey #when omo sync recover runs #then it says there is no recovery phrase, exits 2 and never opens the terminal", async () => {
  const terminal = typing([ENROLLED.join(" ")])
  const r = await runRecover({ terminal: terminal.open }, { plain: true })
  expect(r.exit).toBe(EXIT_UNSUPPORTED_HERE)
  expect(r.err.join("\n")).toContain("has no recovery phrase")
  expect(terminal.opened()).toBe(0)
})

test("#given a key list the service cannot serve #when omo sync recover runs #then it reports the reason, says nothing secret was stored and exits 1", async () => {
  const terminal = typing([ENROLLED.join(" ")])
  const r = await runRecover({ terminal: terminal.open }, { chain: { listKeys: async () => null } })
  expect(r.exit).toBe(1)
  expect(r.err.join("\n")).toContain("Recovery did not complete (unavailable)")
})

test("#given the enrolled phrase and a rotation append the service refuses #when omo sync recover runs #then the device joins read-only and is told to run recover again", async () => {
  const terminal = typing([ENROLLED.join(" ")])
  const r = await runRecover(
    { terminal: terminal.open },
    { chain: { appendKeys: async () => ({ ok: false, reason: "refused" }) } },
  )
  expect(r.exit).toBe(0)
  expect(r.out.join("\n")).toContain("another step is still pending")
})

// Security design 10's rollout hold on the shipped verb: a terminal the 5.2 check refuses for a held reason keeps today's
// behaviour, and a held holder class is named in one line; an SDK root never gets the hold (sdk-sync-recover.test.ts).
const NOTICE = "Note: this terminal is not yet checked as strictly as OmO will check it; it is allowed as before."
const inTmux = { ...listedEmulatorWorld(), holders: [node(3000, rootFile("/usr/bin/tmux"))] }

test("#given a tmux pane, which the 5.2 check refuses as a held multiplexer #when omo sync recover runs #then it recovers as today and says once that the stricter check is not yet applied", async () => {
  const terminal = typing([ENROLLED.join(" ")])
  const r = await runRecover({ terminal: terminal.open, terminalPorts: () => terminalPorts(inTmux) })
  expect(r.exit).toBe(0)
  expect(r.err.filter((line) => line === NOTICE)).toHaveLength(1)
})

test("#given a platform the 5.2 check does not support yet #when omo sync recover runs #then it recovers as today with no notice", async () => {
  const terminal = typing([ENROLLED.join(" ")])
  const r = await runRecover({
    terminal: terminal.open,
    terminalPorts: () => terminalPorts({ ...virtualConsoleWorld(), identityPlatform: null }),
  })
  expect(r.exit).toBe(0)
  expect(r.err).not.toContain(NOTICE)
})

test("#given a listed emulator's holder outside every list, the unlisted class #when omo sync recover runs #then the hold applies with its notice", async () => {
  const terminal = typing([ENROLLED.join(" ")])
  const r = await runRecover({ terminal: terminal.open, terminalPorts: () => terminalPorts(listedEmulatorWorld()) })
  expect(r.exit).toBe(0)
  expect(r.err.filter((line) => line === NOTICE)).toHaveLength(1)
})
