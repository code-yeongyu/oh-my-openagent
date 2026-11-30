import { describe, expect, test } from "bun:test"
import type { World } from "../../device-service-core/test/local-api/conformance/world.ts"
import { useRemoteCliCleanup } from "./remote-cli-harness"
import { liveKey, PEER, personWorld } from "./remote-person-world"
import { onEngine } from "./remote-session-engine"
import baseAnswers from "./remote-session-verbs-ended.base.json"

// T1a of #14943 (#13016): what `omo remote` answers for a session its device lists as ENDED, in human and --json output,
// with its exit code and what reached that device. The model, interrupt and close verbs answer as the base branch does
// (held-answers.ts "remote-verbs-ended-row", rows of T1b and T1b-m).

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

// The base branch's answers, captured by running these verbs in the base tree (not typed here): the verbs keep them while
// HELD_ANSWERS lists "remote-verbs-ended-row"; the slice that clears those rows removes the entry and replaces these pins.
const PINS: readonly Pin[] = baseAnswers.answers
// A send with no idempotency key is named by a random delivery id: the pin names it <random>.
const RANDOM_ID = /"delivery_id":"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"/g

describe("T1a: omo remote session verbs on an ended session, as they answer today", () => {
  test.each(PINS.map((pin) => [pin.args.join(" "), pin] as const))(
    "#given the peer lists its session as ended #when omo remote %s runs #then it prints, exits and sends what is pinned",
    async (_args, pin) => {
      const { code, out, err, commands } = await onEngine([...pin.args], { world: endedWorld() })
      const shown = out.map((line) => line.replace(RANDOM_ID, '"delivery_id":"<random>"'))
      expect({ code, out: shown, err, sent: commands }).toEqual({
        code: pin.code,
        out: [...pin.out],
        err: [...pin.err],
        sent: [...pin.sent],
      })
    },
  )
})
