import { afterEach, expect, test } from "bun:test"
import { disposeSyncRpcFixtures, owner, setup } from "./sync-rpc-test-support"
import { AccountHttpError } from "../../../../memory-core/src/sync/account/http"
afterEach(disposeSyncRpcFixtures)

const GENERIC = "The service refused this sync request."

// #12123: the service's own code decides what the settings page can offer; its message text never crosses.
const KNOWN = [
  ["not_available", 403, "Memory sync isn't available yet. Your memory stays on this device until it launches."],
  ["entitlement_required", 403, "Memory sync isn't included in this account's plan."],
  ["access_not_open", 403, "OmO isn't open to this account yet."],
  ["device_revoked", 401, "This device was removed from your account. Sign in again to sync."],
  ["reauth_required", 401, "Your sign-in has expired. Sign in again to sync."],
  ["account_deleted", 410, "This account was deleted."],
  ["client_update_required", 426, "Update OmO to keep syncing."],
] as const

for (const [code, status, reason] of KNOWN) {
  test(`#given the service refuses enable with ${code} #when enable settles #then it reports that code with its own copy`, async () => {
    const f = await setup()
    f.runtime.enableSync = async () => {
      throw new AccountHttpError(code, status)
    }
    const { context } = owner("a")
    const result = await f.call("enable", context)
    expect(result).toEqual({ kind: "refused", reason, code })
    // Settings polls this owner-scoped status after enable; it must retain the actionable refusal.
    expect(await f.call("status", context)).toMatchObject({ enable: result })
  })

  test(`#given the service refuses the pending read with ${code} #when pending is read #then it reports that code with its own copy`, async () => {
    const f = await setup()
    const original = f.account.forOperation
    f.account.forOperation = async (authority) => {
      const ports = await original(authority)
      return {
        ...ports,
        pairing: {
          ...ports.pairing,
          listPending: async () => {
            throw new AccountHttpError(code, status)
          },
        },
      }
    }
    expect(await f.call("pending", owner("a").context)).toEqual({ kind: "refused", reason, code })
  })

  test(`#given the service refuses the devices read with ${code} #when devices is read #then it reports that code with its own copy`, async () => {
    const f = await setup()
    const original = f.account.forOperation
    f.account.forOperation = async (authority) => ({
      ...(await original(authority)),
      devices: async () => {
        throw new AccountHttpError(code, status)
      },
    })
    expect(await f.call("devices", owner("a").context)).toEqual({ kind: "refused", reason, code })
  })

  test(`#given the service refuses approve before a pending row with ${code} #when approve begins #then it reports that code with its own copy`, async () => {
    const f = await setup()
    f.runtime.approveDevice = async () => {
      throw new AccountHttpError(code, status)
    }
    expect(await f.call("approve", owner("a").context, { action: "begin", pendingId: "p" })).toEqual({
      kind: "refused",
      reason,
      code,
    })
  })

  test(`#given the service refuses approve after a pending row with ${code} #when the approval settles #then its outcome carries that code with its own copy`, async () => {
    const f = await setup()
    f.runtime.approveDevice = refuseAfterPendingRow(code, status)
    expect(await settledApproval(f)).toMatchObject({ outcome: { kind: "refused", reason, code } })
  })
}

/** An approval that sees its pending row, shows the code, and is then refused by the service. */
const refuseAfterPendingRow =
  (code: string, status: number): Awaited<ReturnType<typeof setup>>["runtime"]["approveDevice"] =>
  async (input) => {
    input.onAnswered({ id: input.pendingId, expires_at: Date.now() + 60_000 })
    await input.confirmCode("012345")
    throw new AccountHttpError(code, status)
  }

const settledApproval = async (f: Awaited<ReturnType<typeof setup>>): Promise<unknown> => {
  const { context } = owner("a")
  await f.call("approve", context, { action: "begin", pendingId: "p" })
  return f.call("approve", context, { action: "confirm", pendingId: "p", code: "012345" })
}

test("#given a service code outside the contract #when an approval is refused after its pending row #then the outcome is the shared generic refusal (#13678)", async () => {
  const f = await setup()
  f.runtime.approveDevice = refuseAfterPendingRow("private-detail", 403)
  const result = await settledApproval(f)
  expect(result).toMatchObject({ code: null })
  expect((result as { readonly outcome: unknown }).outcome).toEqual({ kind: "refused", reason: GENERIC })
  expect(JSON.stringify(result)).not.toContain("private-detail")
})

test("#given a service code outside the contract #when enable settles #then the generic refusal carries no code or service text", async () => {
  const f = await setup()
  f.runtime.enableSync = async () => {
    throw new AccountHttpError("private-detail", 403)
  }
  const result = await f.call("enable", owner("a").context)
  expect(result).toEqual({ kind: "refused", reason: GENERIC })
  expect(JSON.stringify(result)).not.toContain("private-detail")
})
