import { afterEach, describe, expect, test } from "bun:test"
import { createRemoteThreadFixture } from "./thread-remote-fixture"

const { account, surface, cleanup } = createRemoteThreadFixture()
afterEach(cleanup)

// FAP `devices` (security read: the answer names each device by its account name and carries no device id, address or
// host name). toEqual on the whole answer holds that: a field added later fails it.
describe("devices lists the account's devices by name, this machine first (FAP)", () => {
  test("#given a connected account with this mac and an offline studio #when devices runs #then each is a name, a state and a relay entry", async () => {
    const { run } = surface(account({ online: false }).remote)

    const answer: unknown = await run("devices", {})

    expect(answer).toEqual({
      kind: "ok",
      transport: "relay",
      devices: [
        { name: "this mac", state: "online", local: true, relay: [{ name: "this mac", online: true }] },
        { name: "studio", state: "offline", local: false, relay: [{ name: "studio", online: false }] },
      ],
    })
  })

  test("#given an account whose plan has no relay #when devices runs #then only this machine is listed and relay_error names why", async () => {
    const { run } = surface(account({ plan: "plan_required" }).remote)

    const answer: unknown = await run("devices", {})

    expect(answer).toEqual({
      kind: "ok",
      transport: "relay",
      devices: [{ name: "local", state: "online", local: true, relay: [] }],
      relay_error: "relay_requires_paid_plan",
    })
  })
})
