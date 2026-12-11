import { afterEach, describe, expect, test } from "bun:test"
import { B_ROW, createRemoteThreadFixture } from "../thread-remote-fixture"
import { outcomeFailure } from "./outcome"
import type { RemoteCommandOutcome, RemoteSessionRow } from "./ports"

// A device service that is installing or still verifying its own update refuses each new command with the grant
// refusal's reason and names `draining` beside it. It serves again once the update settles, with no grant changed, so
// the sender waits and retries; it never audits a grant, and the retry it is told to make must deliver.

const GONE = "0195f0c2-1a2b-7c3d-8e4f-00000000a001"
const OTHER = "0195f0c2-1a2b-7c3d-8e4f-00000000a002"
const C_ROW: RemoteSessionRow = { ...B_ROW, device: "c", session_id: "rk-c-live", durable_id: OTHER, title: "on c" }
const UPDATING: RemoteCommandOutcome = { kind: "refused", reason: "capability_missing", detail: "draining" }
const WAIT = { reason: "draining", state: "updating", effect: "none", retry_after_ms: 30_000 }

describe("a command refused by a device that is updating its device service", () => {
  const fixture = createRemoteThreadFixture()
  afterEach(fixture.cleanup)

  test("#given a grant refusal naming draining #when it is explained #then it is overloaded with a retry delay and no effect, never scope_denied", () => {
    const failure = outcomeFailure(UPDATING, "b")
    expect(failure.error.code).toBe("overloaded")
    expect(failure.error.details).toEqual({ device: "b", ...WAIT })
  })

  test.each([undefined, "not_carried", "remote_commands_off"])(
    "#given a grant refusal naming %s #when it is explained #then it stays scope_denied",
    (detail) => {
      const refused: RemoteCommandOutcome =
        detail === undefined
          ? { kind: "refused", reason: "capability_missing" }
          : { kind: "refused", reason: "capability_missing", detail }
      expect(outcomeFailure(refused, "b").error.code).toBe("scope_denied")
    },
  )

  test("#given b refused a send to a running thread while updating #when b serves again and the send is retried under the same key #then the retry delivers it once", async () => {
    const options: { admitOutcome?: RemoteCommandOutcome } = { admitOutcome: UPDATING }
    const a = fixture.account(options)
    const { run } = fixture.surface(a.remote)
    const args = { thread: "dur-on-b", message: "hello", idempotency_key: "update-retry-live" }

    expect(await run("thread_send", args)).toMatchObject({
      kind: "error",
      error: { code: "overloaded", details: { device: "b", ...WAIT } },
    })
    delete options.admitOutcome

    expect(await run("thread_send", args)).toMatchObject({ kind: "ok", deduplicated: false })
    expect(a.sent.filter((entry) => entry.rpc?.["type"] === "admit_external_message")).toHaveLength(2)
  })

  test("#given c refused the wake of a thread that is not running while updating #when c serves again and the send is retried under the same key #then the retry delivers it once", async () => {
    const options: Parameters<typeof fixture.account>[0] = {
      wakeFeature: true,
      rows: [B_ROW, C_ROW],
      ended: { c: { [GONE]: "rk-c-gone" } },
      wakeOutcome: UPDATING,
    }
    const a = fixture.account(options)
    const { run } = fixture.surface(a.remote)
    const args = { thread: GONE, message: "hello", idempotency_key: "update-retry-wake" }

    expect(await run("thread_send", args)).toMatchObject({
      kind: "error",
      error: { code: "overloaded", details: { device: "c", ...WAIT } },
    })
    delete options.wakeOutcome

    expect(await run("thread_send", args)).toMatchObject({ kind: "ok", deduplicated: false })
    expect(a.sent.filter((entry) => entry.via === "wake")).toHaveLength(2)
  })
})
