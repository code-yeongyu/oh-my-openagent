import { fixtureProblems } from "../../../script/sdk-parity/fixture-transitions/verify"
import transitions from "../../../script/sdk-parity/fixture-transitions/declared.json"
import { afterAll, describe, expect, test } from "bun:test"
import type { World } from "../../device-service-core/test/local-api/conformance/world.ts"
import { useRemoteCliCleanup } from "./remote-cli-harness"
import { liveKey, PEER, personWorld } from "./remote-person-world"
import { onEngine } from "./remote-session-engine"
import baseAnswers from "./remote-session-verbs-ended.base.json"

// The base corpus is immutable; retiring the three control holds changes six answers and no send.

useRemoteCliCleanup()

type Pin = {
  readonly args: readonly string[]
  readonly code: number
  readonly out: readonly string[]
  readonly err: readonly string[]
  readonly sent: readonly string[]
}

/** The person world with the peer's session listed as ended by its device. */
const endedWorld = (): World => {
  const world = personWorld()
  const ended = liveKey()
  return {
    ...world,
    listing: {
      ...world.listing,
      revisions: world.listing.revisions.map((revision) => ({
        ...revision,
        rows: revision.rows.map((row) =>
          row.device === PEER && row.session_id === ended ? { ...row, state: "ended" } : row,
        ),
      })),
    },
  }
}

const PINS: readonly Pin[] = baseAnswers.answers
const baseline = Object.fromEntries(PINS.map(({ args, ...facts }) => [args.join(" "), facts]))
const observed: Record<string, unknown> = {}
// A send with no idempotency key is named by a random delivery id: the pin names it <random>.
const RANDOM_ID = /"delivery_id":"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"/g

describe("omo remote on an ended session: controls refuse before delivery, send retains the base answer", () => {
  afterAll(() => expect(fixtureProblems("ended-cli", baseline, observed, transitions)).toEqual([]))
  test.each(PINS.map((pin) => [pin.args.join(" "), pin] as const))(
    "#given the peer lists its session as ended #when omo remote %s runs #then it prints, exits and sends what is pinned",
    async (_args, pin) => {
      const { code, out, err, commands } = await onEngine([...pin.args], { world: endedWorld() })
      const shown = out.map((line) => line.replace(RANDOM_ID, '"delivery_id":"<random>"'))
      observed[_args] = { code, out: shown, err, sent: commands }
    },
  )
})
