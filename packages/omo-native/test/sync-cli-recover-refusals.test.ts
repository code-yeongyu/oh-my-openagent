import { afterAll, expect, test } from "bun:test"
import type { RecoverSyncOutcome } from "../../memory-core/src/sync/account/recover-sync"
import { ANCHOR_NEXT_STEP } from "../../memory-core/src/sync/crypto/anchor"
import { removeWorldStateDirs } from "../../memory-core/src/sync/recovery/testing/world.test-support"
import { loadWriteHold, WRITE_HOLD_NEXT_STEP } from "../../memory-core/src/sync/recovery/write-hold"
import { recoverRefusal } from "../sync-recover-guidance"
import { ENROLLED, runRecover, typing } from "./sync-cli-recover.test-support"

afterAll(removeWorldStateDirs)

type Refusal = Extract<RecoverSyncOutcome, { readonly ok: false }>
const REASONS = [
  "cancelled",
  "no-prf",
  "no-user-verification",
  "not-enrolled",
  "history-incomplete",
  "key-mismatch",
  "countersign-mismatch",
  "wrap-refused",
  "wrap-unbound",
  "recovery-expired",
  "unavailable",
  "rp-mismatch",
  "too-many-attempts",
  "approval-required",
  "already-member",
  "unverified",
  "no-recovery-key",
  "too-many-recovery-keys",
  "bad-device",
  "join-refused",
  "join-unconfirmed",
  "stale_base",
  "rate_limited",
  "not_found",
  "refused",
  "phrase_keys_not_accepted",
] as const satisfies ReadonlyArray<Exclude<Refusal["reason"], "pin-conflict" | "pin-corrupt">>

// The CLI contract of #15424: every refusal names the omo command to run next, and a coded reason never reaches the person.
test.each(REASONS)(
  "#given a %s refusal #then its guidance names an omo sync command to run next and never the raw code",
  (reason) => {
    const { message } = recoverRefusal({ ok: false, reason })
    expect(message).toMatch(/`omo sync [a-z]+`/u)
    if (/[-_]/u.test(reason)) expect(message).not.toContain(reason)
  },
)

test.each(["pin-conflict", "pin-corrupt"] as const)(
  "#given a %s refusal #then its guidance carries the refusal's own next step",
  (reason) => {
    const { message } = recoverRefusal({ ok: false, reason, next: ANCHOR_NEXT_STEP })
    expect(message).toContain(ANCHOR_NEXT_STEP)
    expect(message).not.toContain(reason)
  },
)

test("#given a join the service refuses after the write hold is recorded #when omo sync recover runs #then it exits 1 and gives the write hold's next step", async () => {
  const terminal = typing([ENROLLED.join(" ")])
  const r = await runRecover(
    { terminal: terminal.open },
    { chain: { recoveryJoin: async () => ({ ok: false, reason: "stale_base" }) } },
  )
  expect(r.exit).toBe(1)
  expect((await loadWriteHold(r.pinDir, r.world.account)).held).toBe(true)
  expect(r.err.join("\n")).toContain(WRITE_HOLD_NEXT_STEP)
  expect(r.err.join("\n")).toContain("`omo sync recover`")
})
