import { ADMITTED_TERMINAL_HOSTS, runItInAnAdmittedTerminal } from "../admitted-terminals"
import { afterAll, expect, test } from "bun:test"
import { WRITE_HOLD_NEXT_STEP } from "../../memory-core/src/sync/recovery/write-hold"
import { removeWorldStateDirs, verified } from "../../memory-core/src/sync/recovery/testing/world.test-support"
import {
  listedEmulatorWorld,
  node,
  rootFile,
  terminalPorts,
  virtualConsoleWorld,
} from "../../omo-senpi/src/components/omo-sdk/terminal-check/fake.test-support"
import { EXIT_UNSUPPORTED_HERE } from "../sync-cli"
import { recoverRefusal } from "../sync-recover-guidance"
import { words, ENROLLED, typing, runRecover, consentService } from "./sync-cli-recover.test-support"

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

test("#given a valid phrase this account never enrolled, typed three times #when omo sync recover runs #then it asks three times, refuses as history-incomplete and nothing joins", async () => {
  const unenrolled = words(99).join(" ")
  const terminal = typing([unenrolled, unenrolled, unenrolled, ENROLLED.join(" ")])
  const r = await runRecover({ terminal: terminal.open })
  expect(r.exit).toBe(1)
  expect(terminal.typed()).toBe(3)
  expect(r.err).toEqual([recoverRefusal({ ok: false, reason: "history-incomplete" }).message])
  const joined = (await verified(r.world, r.world.owner)).received.some(
    (record) => record.body.kind === "recovery-join",
  )
  expect(joined).toBe(false)
})

test("#given a valid phrase this account never enrolled, then the enrolled one #when omo sync recover runs #then it asks again in the same run and the device recovers", async () => {
  const terminal = typing([words(99).join(" "), ENROLLED.join(" ")])
  const r = await runRecover({ terminal: terminal.open })
  expect(r.exit).toBe(0)
  expect(terminal.typed()).toBe(2)
  expect(terminal.opened()).toBe(1)
  const joins = (await verified(r.world, r.world.owner)).received.filter(
    (record) => record.body.kind === "recovery-join",
  )
  expect(joins.length).toBe(1)
})

test("#given an account whose only recovery key is a passkey #when omo sync recover runs #then it says there is no recovery phrase, exits 2 and never opens the terminal", async () => {
  const terminal = typing([ENROLLED.join(" ")])
  const r = await runRecover({ terminal: terminal.open }, { plain: true })
  expect(r.exit).toBe(EXIT_UNSUPPORTED_HERE)
  expect(r.err.join("\n")).toContain("has no recovery phrase")
  expect(terminal.opened()).toBe(0)
})

test("#given a key list the service cannot serve #when omo sync recover runs #then it names the next command, not the raw reason or a write hold, and exits 1", async () => {
  const terminal = typing([ENROLLED.join(" ")])
  const r = await runRecover({ terminal: terminal.open }, { chain: { listKeys: async () => null } })
  expect(r.exit).toBe(1)
  expect(r.err.join("\n")).toContain("`omo sync recover`")
  expect(r.err.join("\n")).not.toContain("(unavailable)")
  expect(r.err.join("\n")).not.toContain(WRITE_HOLD_NEXT_STEP)
})

test("#given the enrolled phrase and a rotation append the service refuses #when omo sync recover runs #then the device joins read-only, neither switch is turned on, and it is told to run recover again", async () => {
  const service = consentService()
  const terminal = typing([ENROLLED.join(" ")])
  const r = await runRecover(
    { terminal: terminal.open },
    { chain: { appendKeys: async () => ({ ok: false, reason: "refused" }) }, pairing: service.pairing },
  )
  expect(r.exit).toBe(0)
  expect(service.state).toEqual({ account: false, device: false })
  expect(r.out.join("\n")).toContain("`omo sync recover`")
  expect(r.out.join("\n")).not.toContain("memory sync is on")
})

// Security design 10's rollout hold on the shipped verb: a terminal the 5.2 check refuses for a held reason keeps today's
// behaviour, and a held holder class is named in one line; an SDK root never gets the hold (sdk-sync-recover.test.ts).
const NOTICE = "Note: this terminal is not yet checked as strictly as OmO will check it; it is allowed as before."
const inTmux = { ...listedEmulatorWorld(), holders: [node(3000, rootFile("/usr/bin/tmux"))] }

// The hold is read per platform (heldForShippedVerb): on Linux #15649 retires it, so a terminal the 5.2 check refuses
// is refused, and the person is told to run it in a terminal or the desktop app; on a platform with no listed host yet
// (Windows) a held platform_unsupported works as today with one fixed notice line (the LEAD's ruling on #15601 and #15649).
const inAnUnlistedEmulator = listedEmulatorWorld()
const desktopLine = (err: readonly string[]) => err.some((line) => line.includes("OmO desktop app"))

test("#given a tmux pane on Linux #when omo sync recover runs #then it is refused before the phrase terminal opens, naming the desktop app, with no notice", async () => {
  const terminal = typing([ENROLLED.join(" ")])
  const r = await runRecover({ terminal: terminal.open, terminalPorts: () => terminalPorts(inTmux), platform: "linux" })
  expect(r.exit).toBe(2)
  // The same admitted-terminal list use names (admitted-terminals.ts), so the two verbs cannot drift apart.
  expect(r.err).toContain(runItInAnAdmittedTerminal("`omo sync recover`"))
  expect(r.err.some((line) => line.includes(ADMITTED_TERMINAL_HOSTS))).toBe(true)
  expect(desktopLine(r.err)).toBe(true)
  expect(r.err).not.toContain(NOTICE)
  expect(terminal.opened()).toBe(0)
})

test("#given an emulator outside every list on Linux #when omo sync recover runs #then it is refused the same way, with no notice", async () => {
  const terminal = typing([ENROLLED.join(" ")])
  const r = await runRecover({
    terminal: terminal.open,
    terminalPorts: () => terminalPorts(inAnUnlistedEmulator),
    platform: "linux",
  })
  expect(r.exit).toBe(2)
  expect(desktopLine(r.err)).toBe(true)
  expect(r.err).not.toContain(NOTICE)
  expect(terminal.opened()).toBe(0)
})

test("#given a platform the 5.2 check does not support yet (Windows) #when omo sync recover runs #then it recovers as today and prints exactly the fixed notice line", async () => {
  const terminal = typing([ENROLLED.join(" ")])
  const r = await runRecover({
    terminal: terminal.open,
    terminalPorts: () => terminalPorts({ ...virtualConsoleWorld(), identityPlatform: null }),
    platform: "win32",
  })
  expect(r.exit).toBe(0)
  expect(r.err.filter((line) => line.startsWith("Note:"))).toEqual([NOTICE])
})
