import type { GuardRules } from "./remote-import-guard-check"

// T1a of #14943 (design section 5, deliverable 3): one resolution function. The ladder (the thread-part match), the
// locators (an address resolved to a holder) and the device lookups are held by the cores only: the address core, the
// remote module (the account's ladder resolve stands on), and the thread core's gateway, transports and control. An entry
// or adapter (the thread tools, the SDK, the omo CLI, the TUI) asks thread/address/contract.ts `resolve` instead.
const THREAD = "packages/omo-senpi/src/components/thread/"
const REMOTE = "packages/omo-senpi/src/components/remote/"

const isTestFile = (file: string): boolean =>
  file.endsWith(".test.ts") || file.split("/").some((segment) => segment === "test" || segment === "testing")

export const ADDRESS_PURITY_RULES: GuardRules = {
  testFile: isTestFile,
  s1: [],
  s2Origins: [
    { names: ["matchThread", "resolveDevice"], modules: ["packages/thread-address-core/"] },
    { names: ["resolveTarget"], modules: [`${THREAD}addressing.ts`] },
    { names: ["resolveAddress", "resolveAccountDevice"], modules: [`${THREAD}address/`] },
    { names: ["resolveRemoteDevice"], modules: [`${REMOTE}resolve.ts`] },
  ],
  s2AllowedImporters: [
    "packages/thread-address-core/",
    `${THREAD}address/`,
    `${THREAD}addressing.ts`,
    `${THREAD}gateway/`,
    `${THREAD}remote/`,
    `${THREAD}control/`,
    // The barrels re-export the address core for the sidecar runtime; they hold no ladder of their own.
    `${THREAD}index.ts`,
    `${THREAD}live-surface.ts`,
    `${THREAD}client-runtime.ts`,
    `${REMOTE}attach-open.ts`,
    `${REMOTE}sessions-list.ts`,
    `${REMOTE}resolve.ts`,
    `${REMOTE}sessions.ts`,
  ],
  s3: { surface: () => false, layers: [], entries: [], declarations: { files: new Set(), reaches: "" } },
}

/** The LEAD's named ruling that admitted one holder beyond T1a's baseline, with the reference that will remove it. */
type Approval = { readonly by: string; readonly on: string; readonly ruling: string; readonly tracking: string }
type Offender = { readonly uses: readonly string[]; readonly removedBy: string; readonly approval?: Approval }

// The holders T1a's list started with (#14990): the list only shrinks against them. A holder beyond them is admitted only
// with a recorded approval; addressPurityGrowth fails an addition, or a new lookup on a listed file, that carries none.
const T1A_BASELINE: Readonly<Record<string, readonly string[]>> = {
  "packages/omo-native/account-devices.ts": ["resolveDevice"],
}

// Today's adapters that still hold a lookup of their own (a new holder fails, and a removed one must leave the list in the
// same pull request).
export const ADDRESS_PURITY_OFFENDERS: Readonly<Record<string, Offender>> = {
  "packages/omo-native/account-devices.ts": {
    uses: ["resolveDevice"],
    removedBy: "T1a deliverable 4: omo account devices revoke resolves its device through devices.resolve on the root",
  },
  // The one exception beyond the baseline: the SDK twin of the CLI revoke above (#15631, written before T1a's list).
  // devices.revoke resolves the reference over the account service's listing (every row, offline and machine-bound ones
  // too), which devices.resolve's device-service roster does not hold.
  "packages/omo-senpi/src/components/omo-sdk/devices/revoke.ts": {
    uses: ["resolveDevice"],
    removedBy: "T1a deliverable 4: devices.revoke resolves its device through devices.resolve on the root",
    approval: {
      by: "LEAD",
      on: "2026-11-30",
      ruling: "devices/revoke.ts stays as exactly one explicit exception until T1a deliverable 4 removes it",
      tracking: "T1a: issue #13016, PR #14990, deliverable 4",
    },
  },
}

const recorded = (approval: Approval | undefined): boolean =>
  approval !== undefined &&
  [approval.by, approval.on, approval.ruling, approval.tracking].every((field) => field !== "")

/** Growth past T1a's baseline that no recorded approval admits: a new holder, or a listed holder's new lookup. */
export function addressPurityGrowth(
  offenders: Readonly<Record<string, Offender>>,
  baseline: Readonly<Record<string, readonly string[]>> = T1A_BASELINE,
): string[] {
  const problems: string[] = []
  for (const [file, offender] of Object.entries(offenders)) {
    if (recorded(offender.approval)) continue
    const before = baseline[file]
    if (before === undefined) {
      problems.push(
        `${file} is a new holder (${offender.uses.join(", ")}) with no recorded approval; resolve through devices.resolve`,
      )
      continue
    }
    for (const use of offender.uses)
      if (!before.includes(use)) problems.push(`${file} gained ${use} with no recorded approval`)
  }
  return problems
}

// T1a deliverable 6 (#14937 carried): the stale-route recovery of a send lives once, in the thread core's relay transport
// (thread/remote/): the holder is asked read-only, a parked session is re-addressed or reopened, and a route_unlisted
// refusal is retried once with the first attempt's ids. No adapter asks the holder or reopens a parked row itself.
// thread_read asks the same holder view and reopens a parked row for its own answer (#14799), not for a send, and is
// named here for that.
export const STALE_ROUTE_RULES: GuardRules = {
  testFile: isTestFile,
  s1: [],
  s2Origins: [
    { names: ["holderView", "sessionFileOf"], modules: [`${THREAD}remote/find-session.ts`] },
    { names: ["reopenParkedRow"], modules: [`${THREAD}remote/reopen-parked.ts`] },
  ],
  s2AllowedImporters: [
    `${THREAD}remote/`,
    // The barrels re-export the transport's pieces for the sidecar runtime; they recover nothing themselves.
    `${THREAD}index.ts`,
    `${THREAD}live-surface.ts`,
    `${THREAD}client-runtime.ts`,
    `${THREAD}sdk-core/reads.ts`,
  ],
  s3: { surface: () => false, layers: [], entries: [], declarations: { files: new Set(), reaches: "" } },
}
