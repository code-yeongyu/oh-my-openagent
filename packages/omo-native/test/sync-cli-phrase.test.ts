import { afterEach, expect, mock, test } from "bun:test"
import { Command } from "commander"

import { ACCOUNT, fixture } from "../../memory-core/src/sync/account/testing/genesis-enable.test-support"
import { BIP39_ENGLISH_ROWS } from "../../memory-core/src/sync/recovery/bip39/english"
import { writePhraseGenesisMarker } from "../../memory-core/src/sync/genesis/phrase-marker"
import { phraseMarkerExists } from "../../memory-core/src/sync/account/testing/phrase-enable.test-support"
import { phraseNoticeStatus } from "../../memory-core/src/sync/account/phrase-notice"
import { enableSync } from "../../memory-core/src/sync/account/enable"
import { failAnchorListingAfterPin } from "../../memory-core/src/sync/crypto/testing/retired-pin-listing.test-support"
import { configureSyncCommands, EXIT_UNSUPPORTED_HERE, type SyncCommandDependencies } from "../sync-cli"
import type { SyncContext } from "../sync-context"
import type { PhraseTerminal } from "../sync-phrase-tty"
import {
  terminalPorts,
  virtualConsoleWorld,
} from "../../omo-senpi/src/components/omo-sdk/terminal-check/fake.test-support"

const WORDS = new Set(BIP39_ENGLISH_ROWS.join(" ").split(" "))
const initialExitCode = process.exitCode
const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  process.exitCode = initialExitCode ?? 0
  for (const close of cleanups.splice(0).reverse()) await close()
})

const scriptedTerminal = () => {
  const written: string[] = []
  let opened = 0
  const open = (): PhraseTerminal => {
    opened += 1
    return {
      write: (text) => void written.push(text),
      discardTyped: () => undefined,
      readLine: async () => {
        const screen = written.join("")
        const asked = /Type words ([0-9, ]+) of your recovery phrase/.exec(
          screen.slice(screen.lastIndexOf("Type words")),
        )
        if (asked === null || screen.lastIndexOf("Type words") < screen.lastIndexOf("press Enter")) return ""
        const shown = [...screen.matchAll(/^ ?([0-9]{1,2})\. ([a-z]+)\r*$/gmu)].map((match) => match[2] ?? "")
        return (asked[1] ?? "")
          .split(", ")
          .map((position) => shown[Number(position) - 1] ?? "")
          .join(" ")
      },
      close: () => undefined,
    }
  }
  return { open, written, opened: () => opened }
}

// Review LOW (#13337 @ c11d6cfd): the CLI's own fixed copy ("Memory sync is on for this device.") holds BIP39 words,
// so a random phrase containing "memory" or "device" failed ~2.3% of runs. Fixed copy lines are removed first; a
// leak is a shown word in any other output line.
const CLI_COPY = new Set([
  "Memory sync is on for this device.",
  "Your memory is recovered on this device and memory sync is on.",
])
const leakedWords = (shown: ReadonlyArray<string>, lines: ReadonlyArray<string>): ReadonlyArray<string> => {
  const tokens = new Set(
    lines.filter((line) => !CLI_COPY.has(line)).flatMap((line) => line.toLowerCase().split(/[^a-z]+/u)),
  )
  return shown.filter((word) => WORDS.has(word) && tokens.has(word))
}

const shownWords = (terminal: ReadonlyArray<string>): ReadonlyArray<string> =>
  [...terminal.join("").matchAll(/^ ?[0-9]{1,2}\. ([a-z]+)\r*$/gmu)].map((match) => match[1] ?? "")

const runEnable = async (
  dependencies: Partial<SyncCommandDependencies>,
  before: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void> = async () => undefined,
  setup: { readonly server?: Parameters<typeof fixture>[0]; readonly productionFloor?: boolean } = {},
) => {
  const f = await fixture(setup.server)
  cleanups.push(f.close)
  await before(f)
  const { genesis: _genesis, method: _method, rpId: _rp, userName: _user, roaming: _roaming, ...base } = f.input
  const context: SyncContext = {
    ...base,
    authority: { signal: new AbortController().signal, admit: (dispatch) => dispatch() },
  }
  const out: string[] = []
  const err: string[] = []
  const program = new Command("omo").exitOverride()
  configureSyncCommands(program, {
    terminalPorts: () => terminalPorts(virtualConsoleWorld()),
    context: async () => context,
    clock: { now: () => 0, sleep: async () => undefined },
    output: (line) => void out.push(line),
    error: (line) => void err.push(line),
    confirm: async () => false,
    interactive: true,
    terminalAvailable: () => true,
    ...(setup.productionFloor === true ? {} : { phraseFloor: async () => "on" as const }),
    ...dependencies,
  })
  await program.parseAsync(["sync", "enable"], { from: "user" })
  return { f, out, err, exit: process.exitCode }
}

for (const marker of ["PI_CODING_AGENT", "AI_AGENT", "CI"] as const) {
  test(`#given ${marker} is set (even empty) #when enable must create a phrase #then it refuses before any terminal opens, writes nothing and exits 2`, async () => {
    const terminal = scriptedTerminal()
    const r = await runEnable({ env: { [marker]: "" }, terminal: terminal.open })
    expect(r.exit).toBe(EXIT_UNSUPPORTED_HERE)
    expect(r.err).toContain("Run `omo sync enable` yourself in a terminal.")
    expect(terminal.opened()).toBe(0)
    expect(r.f.entries).toEqual([])
    expect(r.f.server.switches).toEqual([])
  })
}

test("#given the terminal check reports no controlling terminal #when enable must create a phrase #then it refuses before opening any terminal and writes nothing", async () => {
  const terminal = scriptedTerminal()
  const r = await runEnable({
    env: {},
    terminal: terminal.open,
    terminalAvailable: () => false,
  })
  expect(r.exit).toBe(EXIT_UNSUPPORTED_HERE)
  expect(r.err).toContain("Run `omo sync enable` yourself in a terminal.")
  expect(terminal.opened()).toBe(0)
  expect(r.f.entries).toEqual([])
})

test("#given the retired OMO_MEMORY_SYNC_PHRASE_GENESIS flag unset or 0 and a service that accepts phrase keys #when enable must create a phrase #then the service's answer alone decides and the genesis is created (#14432)", async () => {
  for (const env of [{}, { OMO_MEMORY_SYNC_PHRASE_GENESIS: "0" }]) {
    const terminal = scriptedTerminal()
    const r = await runEnable({ env, terminal: terminal.open }, undefined, {
      server: { acceptsPhraseKeys: true },
      productionFloor: true,
    })
    expect(r.err).toEqual([])
    expect(r.exit).toBe(0)
    expect(r.out).toContain("Memory sync is on for this device.")
  }
})

test("#given a person at the terminal #when enable creates a phrase genesis #then the words appear only on the terminal, never in stdout or stderr", async () => {
  const terminal = scriptedTerminal()
  const r = await runEnable({ env: {}, terminal: terminal.open })
  expect(r.exit).toBe(0)
  expect(r.out).toContain("Memory sync is on for this device.")
  const shown = shownWords(terminal.written)
  expect(shown.length).toBe(24)
  expect(leakedWords(shown, [...r.out, ...r.err])).toEqual([])
  expect(terminal.written.join("")).toContain(`Save your recovery phrase for ${ACCOUNT}`)
  expect(terminal.written.at(-1)).toContain("\u001b[?1049l")
})

// #12382 review L2 (moved here in the A4 train, where enable creates its genesis through the phrase path): the CLI's own
// error sink, not the library, tells the person the root-change check was skipped, and the pinned enable still exits 0.
test("#given a phrase genesis that pinned but could not read the retired pins #when enable completes #then stderr names the skipped check once and it exits 0", async () => {
  const terminal = scriptedTerminal()
  try {
    const r = await runEnable({ env: {}, terminal: terminal.open }, async (f) => {
      failAnchorListingAfterPin(f.input.pinDir)
    })
    mock.restore()
    expect(r.exit).toBe(0)
    expect(r.out).toContain("Memory sync is on for this device.")
    // The skipped check is named once, its cause as a closed class (the SDK owner's ruling), never the errno text.
    expect(r.err.filter((line) => line.includes("could not check whether"))).toEqual([
      "This device could not check whether this account's memory history changed (its records could not be read: permission denied). If you did not reset memory sync, check your devices.",
    ])
  } finally {
    mock.restore()
  }
})

// #13631 (CLI half): with no injected floor port the CLI reads the service floor itself, fresh, through the
// operation's own signed-in chain (`GET /v1/sync/state` `accepts_phrase_keys`). Only a literal true creates a phrase.
for (const [label, acceptsPhraseKeys] of [
  ["true", true],
  ["false", false],
  ["absent", undefined],
] as const) {
  test(`#given no injected floor port and accepts_phrase_keys ${label} on the service state route #when enable must create a phrase #then ${acceptsPhraseKeys === true ? "the phrase genesis is created" : "it is refused as unavailable and nothing is written"}`, async () => {
    const terminal = scriptedTerminal()
    const r = await runEnable({ env: {}, terminal: terminal.open }, undefined, {
      server: acceptsPhraseKeys === undefined ? {} : { acceptsPhraseKeys },
      productionFloor: true,
    })
    if (acceptsPhraseKeys === true) {
      expect(r.exit).toBe(0)
      expect(r.out).toContain("Memory sync is on for this device.")
      expect(shownWords(terminal.written).length).toBe(24)
      return
    }
    expect(r.exit).toBe(EXIT_UNSUPPORTED_HERE)
    expect(r.err.at(-1)).toContain("could not confirm that the service accepts recovery phrases")
    expect(r.err.join("\n")).toContain("(service-floor-off)")
    expect(shownWords(terminal.written)).toEqual([])
    expect(r.f.entries).toEqual([])
    expect(r.f.server.switches).toEqual([])
  })
}

test("#given a shown phrase that contains memory and device #when the only output is the CLI's success line #then no leak is reported (no random false failure)", () => {
  expect(leakedWords(["memory", "device", "abandon"], ["Memory sync is on for this device."])).toEqual([])
  expect(leakedWords(["memory", "device", "abandon"], ["debug: abandon"])).toEqual(["abandon"])
})

test("#given a void notice on the terminal #when the person cancels it instead of pressing Enter #then stderr says nothing changed and the notice is not acknowledged", async () => {
  const terminal = { opened: 0 }
  const open = (): PhraseTerminal => {
    terminal.opened += 1
    return { write: () => undefined, discardTyped: () => undefined, readLine: async () => null, close: () => undefined }
  }
  const f = await fixture()
  cleanups.push(f.close)
  await writePhraseGenesisMarker(
    { pinDir: f.input.pinDir, account: ACCOUNT, principalId: f.keyring.principal().id },
    {
      version: 1,
      account: ACCOUNT,
      startedAt: 0,
    },
  )
  const { genesis: _genesis, method: _method, rpId: _rp, userName: _user, roaming: _roaming, ...base } = f.input
  const err: string[] = []
  const program = new Command("omo").exitOverride()
  configureSyncCommands(program, {
    terminalPorts: () => terminalPorts(virtualConsoleWorld()),
    context: async () => ({
      ...base,
      authority: { signal: new AbortController().signal, admit: (dispatch) => dispatch() },
    }),
    clock: { now: () => 0, sleep: async () => undefined },
    output: () => undefined,
    error: (line) => void err.push(line),
    confirm: async () => false,
    interactive: true,
    env: {},
    terminal: open,
    terminalAvailable: () => true,
    phraseFloor: async () => "on",
  })
  await program.parseAsync(["sync", "enable"], { from: "user" })
  expect(err.join("\n")).toContain("nothing changed")
  expect(terminal.opened).toBe(1)
  // Review LOW (#13337 @ 6e726034): the notice really was NOT acknowledged - the marker stays and still reads void.
  const place = { pinDir: f.input.pinDir, account: ACCOUNT, principalId: f.keyring.principal().id }
  expect(await phraseMarkerExists(f.input.pinDir, place.principalId)).toBe(true)
  expect(await phraseNoticeStatus(place)).toEqual({ phraseVoid: { purpose: "genesis" } })
})

const writeVoidMarker = async (f: Awaited<ReturnType<typeof fixture>>) =>
  writePhraseGenesisMarker(
    { pinDir: f.input.pinDir, account: ACCOUNT, principalId: f.keyring.principal().id },
    {
      version: 1,
      account: ACCOUNT,
      startedAt: 0,
    },
  )

// B11 (security owner's ruling): under an agent marker the verb refuses before anything; a pending void notice is not
// shown there (it belongs on the person's terminal) and stays unacknowledged.
test("#given an undelivered void notice and an agent marker #when enable runs #then it refuses before anything, shows no notice and acknowledges nothing", async () => {
  const terminal = scriptedTerminal()
  const r = await runEnable({ env: { CI: "" }, terminal: terminal.open }, writeVoidMarker)
  expect(r.exit).toBe(EXIT_UNSUPPORTED_HERE)
  expect(r.err).toEqual([
    "Run `omo sync enable` yourself in a terminal.",
    "Or turn memory sync on in the OmO desktop app.",
  ])
  expect(terminal.opened()).toBe(0)
  expect(await phraseMarkerExists(r.f.input.pinDir, r.f.keyring.principal().id)).toBe(true)
})

test("#given the person cancels before the words are shown #when enable runs #then it says nothing was saved and exits 1", async () => {
  const open = (): PhraseTerminal => ({
    write: () => undefined,
    discardTyped: () => undefined,
    readLine: async () => null,
    close: () => undefined,
  })
  const r = await runEnable({ env: {}, terminal: open })
  expect(r.exit).toBe(1)
  expect(r.err).toContain("Turning on memory sync was cancelled. Nothing was saved.")
  expect(r.f.entries).toEqual([])
})

test("#given a device already in the chain whose earlier shown phrase was never saved #when a person runs enable #then it reports sync on and delivers the void notice on the terminal, never stderr", async () => {
  const terminal = scriptedTerminal()
  const r = await runEnable({ env: {}, terminal: terminal.open }, async (f) => {
    expect(await enableSync(f.input)).toEqual({ kind: "joined", created: true })
    await writeVoidMarker(f)
  })
  expect(r.exit).toBe(0)
  expect(r.out).toContain("Memory sync is on for this device.")
  expect(terminal.written.join("")).toContain(
    "The recovery phrase you saw was not saved to your account. Do not keep it.",
  )
  expect(r.err).not.toContain("The recovery phrase you saw was not saved to your account. Do not keep it.")
  expect(await phraseMarkerExists(r.f.input.pinDir, r.f.keyring.principal().id)).toBe(false)
})

const BLOCKERS = [
  { label: "Work MacBook", kind: "desktop", platform: "macos", last_sync_at: "2026-11-19T10:00:00Z" },
  { kind: "cli" },
  { label: "build box", kind: "cli", platform: "linux", last_sync_at: "2026-11-18T10:00:00Z" },
]

test("#given the service names devices that block phrase keys on its state route #when enable must create a phrase #then it names each device to update first, opens no terminal and writes nothing (per-account phrase gate)", async () => {
  const terminal = scriptedTerminal()
  const r = await runEnable({ env: {}, terminal: terminal.open }, undefined, {
    server: { acceptsPhraseKeys: false, extraState: { phrase_key_blockers: BLOCKERS } },
    productionFloor: true,
  })
  expect(r.exit).toBe(EXIT_UNSUPPORTED_HERE)
  expect(r.err.filter((line) => line.includes("is blocking recovery phrase setup"))).toEqual([
    "Work MacBook (desktop app) is blocking recovery phrase setup (last seen 2026-11-19). Update OmO there and let it sync, or sign that device out with `omo account devices revoke <id>` (`omo account devices` lists the ids), then run `omo sync enable` again.",
    "build box (CLI) is blocking recovery phrase setup (last seen 2026-11-18). Update OmO there and let it sync, or sign that device out with `omo account devices revoke <id>` (`omo account devices` lists the ids), then run `omo sync enable` again.",
  ])
  expect(terminal.opened()).toBe(0)
  expect(r.f.entries).toEqual([])
  expect(r.f.server.switches).toEqual([])
})

test("#given the service refuses the phrase append naming a device to update #when enable runs the ceremony #then the words are void and stderr names that device (per-account phrase gate)", async () => {
  const terminal = scriptedTerminal()
  const r = await runEnable({ env: {}, terminal: terminal.open }, async (f) => {
    f.server.phrase.accept = false
    f.server.phrase.detail = { reason: "devices_need_update", devices: [{ ...BLOCKERS[0], lastSyncAt: "x" }] }
  })
  expect(r.exit).toBe(EXIT_UNSUPPORTED_HERE)
  expect(r.err).toContain(
    "Work MacBook (desktop app) is blocking recovery phrase setup (last seen x). Update OmO there and let it sync, or sign that device out with `omo account devices revoke <id>` (`omo account devices` lists the ids), then run `omo sync enable` again.",
  )
  expect(r.f.entries).toEqual([])
})

test("#given a hostile blocker list with escape sequences and far too many rows #when enable is refused #then each printed field is stripped of control characters and the list is capped (review L2)", async () => {
  const escapes = "\u001b[2J\u001b]8;;x\u0007"
  const hostile = Array.from({ length: 50 }, (_, i) => ({
    label: `${escapes}box ${i}`,
    kind: `${escapes}cli`,
    last_sync_at: `${escapes}2026`,
  }))
  const r = await runEnable({ env: {}, terminal: scriptedTerminal().open }, undefined, {
    server: { acceptsPhraseKeys: false, extraState: { phrase_key_blockers: hostile } },
    productionFloor: true,
  })
  const lines = r.err.filter((line) => line.includes("is blocking recovery phrase setup"))
  expect(lines.length).toBe(20)
  expect(r.err.some((line) => /[\u0000-\u001f\u007f-\u009f]/.test(line))).toBe(false)
  expect(lines[0]).toContain("box 0")
})
