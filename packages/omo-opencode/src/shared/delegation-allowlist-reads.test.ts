import { afterEach, describe, expect, test } from "bun:test"

import { resetDelegatedSessionLinksForTesting } from "./delegated-session-links"
import { assertDispatchAllowed, setAllowedProvidersReader } from "./delegation-allowed-providers"

// omo#10378 N3: the allowlist is read from the config files only for a delegated child's request, not for every model
// request of every session.

const client = {
  session: {
    get: async ({ path }: { path: { id: string } }) => ({
      data: { id: path.id, ...(path.id === "ses_child" ? { parentID: "ses_root" } : {}) },
    }),
  },
}
const LISTED = { providerID: "opencodex", modelID: "glm-5.3" }

afterEach(() => {
  setAllowedProvidersReader(() => undefined)
  resetDelegatedSessionLinksForTesting()
})

function countingReader(): { reads: number } {
  const counter = { reads: 0 }
  setAllowedProvidersReader(() => {
    counter.reads += 1
    return ["opencodex"]
  })
  return counter
}

describe("allowlist reads at the dispatch gate", () => {
  test("#given a root session #when its model requests pass the gate #then the allowlist is never read", async () => {
    // given
    const counter = countingReader()

    // when
    await assertDispatchAllowed(client, { sessionID: "ses_root", ...LISTED })
    await assertDispatchAllowed(client, { sessionID: "ses_root", ...LISTED })

    // then
    expect(counter.reads).toBe(0)
  })

  test("#given a delegated child #when its model request passes the gate #then the allowlist is read for it", async () => {
    // given
    const counter = countingReader()

    // when
    await assertDispatchAllowed(client, { sessionID: "ses_child", ...LISTED })

    // then
    expect(counter.reads).toBe(1)
  })

  test("#given a session that cannot be read and the list set #when its request passes the gate #then it is refused", async () => {
    // given
    countingReader()
    const broken = { session: { get: async () => ({}) } }

    // when
    const outcome = await assertDispatchAllowed(broken, { sessionID: "ses_x", ...LISTED }).then(
      () => "sent",
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    )

    // then
    expect(outcome).toContain("could not be read")
  })

  test("#given a session that cannot be read and no list #when its request passes the gate #then it is sent", async () => {
    // given
    const broken = { session: { get: async () => ({}) } }

    // when / then
    expect(await assertDispatchAllowed(broken, { sessionID: "ses_x", ...LISTED })).toBeUndefined()
  })
})
