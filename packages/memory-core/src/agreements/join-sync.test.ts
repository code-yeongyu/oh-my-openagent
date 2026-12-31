import { expect, onTestFinished, test } from "bun:test"

import { GIT_TEST_TIMEOUT, makeDevice } from "../sync/engine/engine-harness.test-support"
import { FakeSyncServer } from "../sync/engine/fake-server.test-support"
import { agreementItemsOf, agreementLedgerOf, renderAgreementsFile } from "./ledger-file"
import { AGREEMENTS_PATH, type AgreementItem } from "./types"

const stamp = (hour: string) => `2026-03-01T${hour}:00:00.000Z`
const original: AgreementItem = {
  id: "1234567890",
  scope: "project",
  by: "agent",
  text: "Check files",
  n: 0,
  status: "active",
  since: "2026-01-01",
  at: stamp("09"),
}
const human = { ...original, by: "human" as const, scope: "global" as const, at: stamp("10") }
const agent = { ...original, text: "Check every file", at: stamp("12") }
const seed = renderAgreementsFile(undefined, [original])
const changes = {
  human: renderAgreementsFile(seed, [human]),
  drop: renderAgreementsFile(seed, [], undefined, Date.parse(stamp("11"))),
  agent: renderAgreementsFile(seed, [agent]),
}

test.each([
  ["human", "agent", "drop"],
  ["agent", "human", "drop"],
  ["human", "drop", "agent"],
  ["drop", "human", "agent"],
  ["agent", "drop", "human"],
  ["drop", "agent", "human"],
] as const)(
  "three stores converge after saving %s + %s before receiving %s",
  async (first, second, last) => {
    // given three offline edits to the same synced rule
    const server = new FakeSyncServer()
    const device = async (name: string) => {
      const store = await makeDevice(server, name, undefined, { realStore: true })
      onTestFinished(() => store.dispose())
      return store
    }
    const a = await device("a")
    const b = await device("b")
    const c = await device("c")
    const devices = [a, b, c]
    await a.write(AGREEMENTS_PATH, seed)
    for (const store of devices) await store.engine.runCycle()
    await a.write(AGREEMENTS_PATH, changes[first])
    await b.write(AGREEMENTS_PATH, changes[second])
    await c.write(AGREEMENTS_PATH, changes[last])

    // when the second device saves the joined pair while the third is still offline
    expect((await a.engine.runCycle()).pushed).toBe(true)
    expect((await b.engine.runCycle()).pushed).toBe(true)
    const pair = await b.read(AGREEMENTS_PATH)
    if (!pair) throw new Error("missing first exchange")
    const joined = agreementItemsOf(pair)
    expect(joined).toEqual(last === "drop" ? [human] : last === "human" ? [agent] : [])
    await b.write(AGREEMENTS_PATH, renderAgreementsFile(pair, joined))
    await b.engine.runCycle()
    expect((await c.engine.runCycle()).pushed).toBe(true)

    // then the raw files agree before any final rewrite, and stay equal after it
    const readAll = () => Promise.all(devices.map((store) => store.read(AGREEMENTS_PATH)))
    for (const store of devices) {
      expect(await store.engine.runCycle()).toMatchObject({ pushed: false, refused: 0, rejectedItems: 0, held: [] })
    }
    const [content, secondCopy, thirdCopy] = await readAll()
    if (!content) throw new Error("missing final exchange")
    expect(secondCopy).toBe(content)
    expect(thirdCopy).toBe(content)
    const ledger = agreementLedgerOf(content)
    expect(ledger.diagnostics).toEqual([])
    expect(ledger.drops?.get(original.id)).toBe(stamp("11"))
    expect(ledger.items).toEqual(last === "drop" ? [] : [agent])
    const saved = renderAgreementsFile(content, ledger.items)
    await c.write(AGREEMENTS_PATH, saved)
    await c.engine.runCycle()
    await Promise.all([a.engine.runCycle(), b.engine.runCycle()])
    expect(await readAll()).toEqual([saved, saved, saved])
  },
  GIT_TEST_TIMEOUT,
)
