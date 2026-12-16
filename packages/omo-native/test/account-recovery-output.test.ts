import { expect, onTestFinished, spyOn, test } from "bun:test"
import type { CredentialStore } from "../../account-core/src/keystore"
import { RecoveryExhausted, RecoveryPending } from "../../account-core/src/owned-refresh"
import { fakeApi, grant, memorySecrets, privateKeys, refusal, temporaryHome } from "../../account-core/src/test-support"
import { SignInError } from "../../account-core/src/protocol"
import { ACCOUNT_EXIT, runAccountVerb } from "../account-cli"

const expired = { ...grant, ...privateKeys, accessTokenExpiresAt: "2000-01-01T00:00:00Z" }

test.each(["500", "timeout", "bad-json"])(
  "a keyed lost answer (%s) exits 6 with the original deadline, never the key",
  async (failure) => {
    const api = fakeApi((request) => {
      expect(request.headers.get("idempotency-key")).toMatch(/^[A-Za-z0-9_-]{43}$/)
      return failure === "500" ? refusal("internal", undefined, 500) : new Response("{")
    })
    const fetcher = spyOn(globalThis, "fetch")
    if (failure === "timeout")
      fetcher.mockRejectedValueOnce(Object.assign(new Error("synthetic timeout"), { code: "ETIMEDOUT" }))
    onTestFinished(() => fetcher.mockRestore())
    const store = memorySecrets().store(api)
    await store.write(expired)
    const output: unknown[] = []
    const dependencies = {
      api,
      store,
      home: await temporaryHome(),
      pinDir: () => "",
      readStdin: async () => "",
      output: (line: string) => output.push(JSON.parse(line)),
      error: () => {},
    }

    expect(await runAccountVerb(dependencies, ["token"])).toBe(ACCOUNT_EXIT.uncertain)
    const stored = await store.read()
    expect(stored).toEqual({
      ...expired,
      refreshState: "uncertain",
      refreshAttempt: expect.objectContaining({ deadline: expect.any(Number) }),
      credentialGeneration: expect.any(String),
    })
    const deadline = new Date((stored?.refreshAttempt as { deadline: number }).deadline).toISOString()
    expect(output).toEqual([{ uncertain: { deadline } }])
    expect(await runAccountVerb(dependencies, ["token"])).toBe(ACCOUNT_EXIT.uncertain)
    expect(output).toEqual(Array.from({ length: 2 }, () => ({ uncertain: { deadline } })))
    expect(fetcher).toHaveBeenCalledTimes(3)
    expect(await store.read()).toEqual(stored)
    await store.write({ ...expired, refreshState: "uncertain" })
    expect(await runAccountVerb(dependencies, ["token"])).toBe(ACCOUNT_EXIT.ended)
    expect(output.at(-1)).toEqual({ ended: { code: "refresh_recovery_expired" } })
    expect(fetcher).toHaveBeenCalledTimes(3)
  },
)

test.each([
  { error: new RecoveryExhausted(), exit: 5, body: { ended: { code: "refresh_recovery_expired" } } },
  {
    error: new RecoveryPending(Date.parse("2030-01-01T00:00:25Z")),
    exit: 6,
    body: { uncertain: { deadline: "2030-01-01T00:00:25.000Z" } },
  },
])("account token maps $error to exit $exit and its exact JSON without rereading", async (outcome) => {
  let reads = 0
  const read = async () => {
    reads++
    throw outcome.error
  }
  const store: CredentialStore = {
    read,
    readAuthoritative: read,
    write: async () => {
      throw new Error("unexpected write")
    },
    clear: async () => {
      throw new Error("unexpected clear")
    },
  }
  const output: unknown[] = []
  const exit = await runAccountVerb(
    {
      api: "https://synthetic.example",
      store,
      home: await temporaryHome(),
      pinDir: () => "",
      readStdin: async () => "",
      output: (line) => output.push(JSON.parse(line)),
      error: () => {},
    },
    ["token"],
  )
  expect(exit).toBe(outcome.exit)
  expect(output).toEqual([outcome.body])
  expect(reads).toBe(1)
})

// desktop#8613: the desktop's token call waited for the lock while another process (memory sync, a terminal) was inside
// a renewal. That renewal's journal is not a verdict, so the answer is exit 6, never the exit 5 that signs the desktop out.
test.each([
  {
    journal: { refreshAttempt: { deadline: Date.parse("2030-01-01T00:00:25Z") } },
    body: { deadline: "2030-01-01T00:00:25.000Z" },
  },
  { journal: {}, body: {} },
])("a token call that gets no verdict over a renewal journal exits 6 with $body", async ({ journal, body }) => {
  let reads = 0
  const read = async () => {
    reads++
    if (reads === 1) throw new SignInError("synthetic credential lock wait timeout")
    return { ...expired, refreshState: "uncertain" as const, ...journal }
  }
  const store: CredentialStore = {
    read,
    readAuthoritative: read,
    write: async () => {
      throw new Error("unexpected write")
    },
    clear: async () => {
      throw new Error("unexpected clear")
    },
  }
  const output: unknown[] = []
  const exit = await runAccountVerb(
    {
      api: "https://synthetic.example",
      store,
      home: await temporaryHome(),
      pinDir: () => "",
      readStdin: async () => "",
      output: (line) => output.push(JSON.parse(line)),
      error: () => {},
    },
    ["token"],
  )
  expect(exit).toBe(ACCOUNT_EXIT.uncertain)
  expect(output).toEqual([{ uncertain: body }])
})

test("adopt strips local recovery markers but preserves service owner and fresh-authorization input", async () => {
  const store = memorySecrets().store("https://synthetic.example")
  const incoming = {
    ...grant,
    ...privateKeys,
    refreshState: "uncertain",
    refreshAttempt: { idempotencyKey: "stray-journal" },
    owner: {
      accountId: "account",
      deviceId: grant.device.id,
      familyId: "family",
      generation: 1,
      ownerHandle: "opaque-owner",
    },
    freshAuthorizationProof: "synthetic-fresh-proof",
  }
  const exit = await runAccountVerb(
    {
      api: "https://synthetic.example",
      store,
      home: await temporaryHome(),
      pinDir: () => "",
      readStdin: async () => JSON.stringify(incoming),
      output: () => {},
      error: () => {},
    },
    ["adopt"],
  )
  expect(exit).toBe(ACCOUNT_EXIT.ok)
  expect(await store.read()).toEqual({
    ...grant,
    ...privateKeys,
    owner: incoming.owner,
    freshAuthorizationProof: incoming.freshAuthorizationProof,
    credentialGeneration: expect.any(String),
  })
})
