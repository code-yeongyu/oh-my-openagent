import { APP_OPEN_LEGS } from "../probes/hosted-macos-app-open-rule.ts"
import { LEDGER_HEADER } from "../probes/hosted-macos-live-ledger.ts"
import type { RecordedRun } from "./macos-live-records.ts"
import { type Image, RUNS, type RunName, SELF_TEST } from "./macos-live-set.ts"

// Synthetic records of the hosted macOS set: what every run prints when all of its legs hold.

export const SHA = "a".repeat(40)

const clean = (scenario: string): string =>
  `SENTINEL ${scenario} verdict=clean key_focus=none window_raised=none typing=none pointer=none clipboard=none space=none dialog=none activation=none`

const refusal = (leg: string, code: string): string[] => [
  `FACT ${leg} ${JSON.stringify({ refused: code, toggles: 0 })}`,
  clean(leg),
]

const ended = (leg: string): string[] => [
  `FACT ${leg} ${JSON.stringify({ ms: 180, fronts: ["user", "target", "user"], received: false })}`,
]

const none = { signal: "none", firstAt: null, count: 0 }
const happened = { signal: "happened", firstAt: 12, count: 2 }
const origin = {
  key_focus: "typist/field",
  window_raised: "typist#1,target#2",
  typing: "text=",
  pointer: "400,300",
  clipboard: "7",
  space: "1",
  dialog: "0",
  activation: "100",
}
export const CELL = {
  id: "macos/aqua/native/click/px/foreground",
  observed: { kind: "delivered" },
  oracle: { observed: 1 },
  durationMs: 900,
  lease: { mode: "foreground", displayVisible: true, origin, afterLease: origin },
  journal: {
    key_focus: happened,
    window_raised: happened,
    typing: none,
    pointer: happened,
    clipboard: none,
    space: none,
    dialog: none,
    activation: happened,
  },
}

const guardRow = (name: string, facts: string): string => ["ROW", name, "macos-15", "PASS", facts].join("\t")
const ledgerRow = (name: string, verdict: string): string => [name, "macos-15", verdict, "measured", "rerun"].join("\t")

const TRANSCRIPTS: Readonly<Record<RunName, readonly string[]>> = {
  "sentinel-selftest": [
    "SENTINEL_NEGATIVE_CONTROL pointer_warp_50px=detected",
    "SENTINEL_OFF_SPACE control=detected",
    "SENTINEL_SELFTEST signals=8 detected=8 null_false_positives=0",
  ],
  "off-space-capture": [
    `FACT off-space-capture ${JSON.stringify({ placement: "other", colour: 0.92, spaceBefore: "3", spaceAfter: "3" })}`,
    clean("off-space-capture"),
  ],
  "capture-helper": [`FACT capture-helper ${JSON.stringify({ width: 1024, height: 768 })}`, clean("capture-helper")],
  "shipped-engine-input": [
    `FACT shipped-engine-input ${JSON.stringify({ without: "StopPathUnavailable", given: null, withdrawn: "ControlRequired", toggles: 1 })}`,
    clean("shipped-engine-input"),
  ],
  "background-click": ['FACT background-click {"toggles":1}', clean("background-click")],
  "background-click-off-space": refusal("background-click-off-space", "BackgroundUnavailable"),
  "background-open": APP_OPEN_LEGS.map((act) => `LEG ${act} PASS origin=100 target=200`),
  "engine-press": ['FACT engine-press {"refused":null,"toggles":1}', clean("engine-press")],
  "ax-press-off-space": ["ax-press-off-space-no-token", "ax-press-off-space"].flatMap((act) => [
    clean(act),
    `LEG ${act} PASS pressCount=0->1 act=0`,
  ]),
  "lease-return": [
    `CELL ${JSON.stringify(CELL)}`,
    `FACT lease-return ${JSON.stringify({ fronts: ["user", "target", "user"] })}`,
  ],
  "lease-space-visit": refusal("lease-space-visit", "SpaceUnsupported"),
  "lease-escape": ended("lease-escape"),
  "lease-user-key": ended("lease-user-key"),
  "lease-border": [`FACT lease-border ${JSON.stringify({ before: 10, during: 9_000, after: 10, fronts: ["user"] })}`],
  "lease-cursor": ['FACT lease-cursor {"before":2,"during":62,"after":2}'],
  "input-guard": [
    guardRow("unguarded-control", "key_ms=9.0"),
    guardRow("lease-yields-to-key", "ended_ms=102.2"),
    guardRow("lease-yield-escape", "ended_ms=99.2"),
    guardRow("lease-hold-escape", "ended_ms=101.9"),
    guardRow("guard-yields-to-click", "poll=x"),
    guardRow("guard-holds-then-disarms", "withheld=1"),
    guardRow("busy-session-yield-escape", "input_back_ms=552.0"),
    guardRow("busy-session-hold-escape", "input_back_ms=547.9"),
    guardRow("guard-process-killed", "input_back_ms=23.4"),
    guardRow("guard-process-stopped", "input_back_ms=1074.5"),
    guardRow("guard-thread-frozen", "seen_ms=300.0"),
    guardRow("unguarded-again", "key_ms=9.0"),
  ],
  "cursor-glide": [
    LEDGER_HEADER,
    ledgerRow("panel-properties", "CONFIRMS"),
    ledgerRow("glide-frames", "CONFIRMS"),
    ledgerRow("glide-cadence", "UNMEASURED"),
    ledgerRow("glide-stills", "CONFIRMS"),
    clean("cursor-glide"),
  ],
}

/** One whole green run of the set on `image`, in the order the runner takes. */
export function greenRecords(image: Image): RecordedRun[] {
  const names = Object.keys(RUNS).filter((name): name is RunName => name in TRANSCRIPTS)
  return names.map((run, index) => ({
    run,
    image,
    sha: SHA,
    startedMs: run === SELF_TEST ? 0 : index * 1_000,
    endedMs: index * 1_000 + 900,
    end: { kind: "exit", code: 0 },
    cores: 3,
    load: [1.5],
    transcript: TRANSCRIPTS[run].join("\n"),
  }))
}
