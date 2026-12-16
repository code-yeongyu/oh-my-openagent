import { expect, test } from "bun:test"
import type { AccountHttp } from "../account/http.ts"
import type { SyncOperationOptions } from "../operation-authority.ts"
import {
  boundedServiceFloor,
  type PhraseGate,
  phraseCreationRefusal,
  phraseKeyBlockersOf,
  readServiceFloor,
} from "./phrase-gate.ts"

const chain = {} as AccountHttp

const gateWith = (serviceFloor: PhraseGate["serviceFloor"]): PhraseGate => ({
  enabled: true,
  serviceFloor,
  floorTimeoutMs: 5,
  refused: () => undefined,
})

test("#given a blocker label carrying bidi overrides, isolates and zero-width characters #when it is decoded #then none of them reach the label (review L3)", () => {
  const [row] = phraseKeyBlockersOf([
    {
      label: "\u202eevil\u202c \u2066box\u2069\u200b\ufeff\u2060\u3164 mac",
      kind: "cli\u200f",
      platform: "\u061clinux",
    },
  ])
  expect(row).toEqual({ label: "evil box mac", kind: "cli", platform: "linux", lastSyncAt: "" })
})

test("#given labels that need ZWNJ or ZWJ, and one made only of joiners and fillers #when they are decoded #then the joiners are kept and the invisible label is dropped (review L1 at 6e86b2b)", () => {
  const persian = "\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645"
  const coder = "\u{1f469}\u200d\u{1f4bb} laptop"
  const rows = phraseKeyBlockersOf([{ label: persian }, { label: coder }, { label: "\u200d\u200c\u115f\u3164\uffa0 " }])
  expect(rows.map((row) => row.label)).toEqual([persian, coder])
})

test("#given a label whose cap falls inside a surrogate pair #when it is decoded #then the cap counts code points and never leaves half a pair (review L3)", () => {
  const [row] = phraseKeyBlockersOf([{ label: `${"a".repeat(119)}\u{1f600}tail` }])
  expect(row?.label).toBe(`${"a".repeat(119)}\u{1f600}`)
  expect(/[\ud800-\udbff](?![\udc00-\udfff])/.test(row?.label ?? "")).toBe(false)
})

test("#given a floor port that never answers #when the bounded floor is read #then it is unknown within the gate's timeout (review L4)", async () => {
  expect(
    await boundedServiceFloor(
      gateWith(() => new Promise(() => {})),
      chain,
    ),
  ).toBe("unknown")
})

test("#given a floor port answering a malformed shape #when the bounded floor is read #then it is unknown, and an empty blocker list is off (review L4)", async () => {
  const bogus = gateWith(async () => "yes" as unknown as "on")
  expect(await boundedServiceFloor(bogus, chain)).toBe("unknown")
  expect(
    await boundedServiceFloor(
      gateWith(async () => ({ blockedBy: [] })),
      chain,
    ),
  ).toBe("off")
  expect(
    await boundedServiceFloor(
      gateWith(async () => "on"),
      chain,
    ),
  ).toBe("on")
})

test("#given a state read that never answers #when the gate refuses at the floor timeout #then the read's signal is aborted, so nothing outlives the refusal (#13692)", async () => {
  const reads: AbortSignal[] = []
  const hanging = {
    state: (operation?: SyncOperationOptions) => {
      if (operation?.signal !== undefined) reads.push(operation.signal)
      return new Promise<never>(() => {})
    },
  } as unknown as AccountHttp
  const refused: string[] = []
  const gate: PhraseGate = {
    enabled: true,
    serviceFloor: readServiceFloor,
    floorTimeoutMs: 5,
    refused: (reason) => refused.push(reason),
  }
  expect(await phraseCreationRefusal(gate, "acct", hanging)).toEqual({ reason: "service-floor-off" })
  expect(refused).toEqual(["service-floor-off"])
  expect(reads).toHaveLength(1)
  expect(reads[0]?.aborted).toBe(true)
})

test("#given a floor port that answers in time #when the bounded floor is read #then its signal is released once the answer is settled (#13692)", async () => {
  let seen: AbortSignal | undefined
  const answer = await boundedServiceFloor(
    gateWith(async (_chain, signal) => {
      seen = signal
      expect(signal.aborted).toBe(false)
      return "on"
    }),
    chain,
  )
  expect(answer).toBe("on")
  expect(seen?.aborted).toBe(true)
})
