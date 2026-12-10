import { expect, test } from "bun:test"

import type { EngineStatus } from "@oh-my-opencode/memory-core/sync-engine"

import {
  SYNC_BLOCKED_NOTICE_PREFIX,
  SYNC_HELD_NOTICE_PREFIX,
  SYNC_RECOVERED_NOTICE,
  createSyncStatusNotifier,
  deliverSyncStatusChange,
} from "./sync-status-surface"

const failing = (kind: "offline" | "auth_expired", reason: string, action: string): EngineStatus => ({
  kind: "failing",
  since: 0,
  attempts: 3,
  failure: { kind, reason, action },
})

test("#given a failure starts in the background #when its repo becomes active #then its unseen failure is announced once (#11059)", async () => {
  const notices: Array<{ message: string; level: string }> = []
  const notifier = createSyncStatusNotifier(async () =>
    failing("offline", "Cannot reach the service.", "Check your connection."),
  )
  const ui = { notify: (message: string, level: "info" | "warning" | "error") => notices.push({ message, level }) }
  await deliverSyncStatusChange({
    repo: "/repo",
    isActiveRepo: false,
    notifier,
    ui,
    refreshFooter: () => {},
    pushRpc: async () => {},
  })
  expect(notices).toEqual([])

  await notifier.changed("/repo", ui)
  await notifier.changed("/repo", ui)

  expect(notices).toEqual([
    { message: "Memory sync is blocked. Cannot reach the service. Check your connection.", level: "warning" },
  ])
})

test("#given sync transitions #when the notifier hears them #then the person gets one notice per failure kind with its reason and action, and one on recovery (omo #10637)", async () => {
  let status: EngineStatus | null = { kind: "synced", at: 1, updatedWhileOffline: 0 }
  const notices: Array<{ message: string; level: string }> = []
  const ui = { notify: (message: string, level: "info" | "warning" | "error") => notices.push({ message, level }) }
  const notifier = createSyncStatusNotifier(async () => status)

  await notifier.changed("/repo", ui)
  expect(notices).toEqual([])

  status = failing("offline", "Cannot reach the service.", "Check your connection.")
  await notifier.changed("/repo", ui)
  await notifier.changed("/repo", ui)
  status = failing("auth_expired", "Sign-in expired.", "Sign in to OmO again.")
  await notifier.changed("/repo", ui)
  status = { kind: "synced", at: 2, updatedWhileOffline: 0 }
  await notifier.changed("/repo", ui)
  await notifier.changed("/repo", ui)

  expect(notices).toEqual([
    { message: "Memory sync is blocked. Cannot reach the service. Check your connection.", level: "warning" },
    { message: "Memory sync is blocked. Sign-in expired. Sign in to OmO again.", level: "warning" },
    { message: SYNC_RECOVERED_NOTICE, level: "info" },
  ])
})

test("#given a stranded lock that moves to another path #when the notifier hears it #then the person gets a new notice naming the new path (omo #10637 review L1)", async () => {
  const lockAt = (path: string): EngineStatus => ({
    kind: "failing",
    since: 0,
    attempts: 1,
    failure: {
      kind: "stranded_lock",
      paths: [path],
      reason: "A git lock blocks sync.",
      action: `Run /memory unlock ${path}.`,
    },
  })
  let status: EngineStatus = lockAt("/m/.git/index.lock")
  const notices: string[] = []
  const notifier = createSyncStatusNotifier(async () => status)
  const ui = { notify: (message: string) => notices.push(message) }
  await notifier.changed("/repo", ui)
  status = lockAt("/m/.git/HEAD.lock")
  await notifier.changed("/repo", ui)
  await notifier.changed("/repo", ui)
  expect(notices).toEqual([
    "Memory sync is blocked. A git lock blocks sync. Run /memory unlock /m/.git/index.lock.",
    "Memory sync is blocked. A git lock blocks sync. Run /memory unlock /m/.git/HEAD.lock.",
  ])
})

test("#given one kept-back file replaced by another #when the notifier hears it #then the person gets a new notice naming the new file (#15912)", async () => {
  const keptBack = (path: string): EngineStatus => ({
    kind: "kept_back",
    files: [{ path, rule: "reserved-device-name" }],
    since: 0,
    at: 1,
  })
  let status: EngineStatus = keptBack("CON.md")
  const notices: string[] = []
  const notifier = createSyncStatusNotifier(async () => status)
  const ui = { notify: (message: string) => notices.push(message) }
  await notifier.changed("/repo", ui)
  status = keptBack("NUL.md")
  await notifier.changed("/repo", ui)
  await notifier.changed("/repo", ui)
  expect(notices).toHaveLength(2)
  expect(notices[1]).toContain("NUL.md")
})

test("#given a status read that rejects #when the notifier hears a change #then it settles without a notice and the next good read still announces (omo #10637 review of #10960, LOW 3)", async () => {
  let fail = true
  const notices: string[] = []
  const notifier = createSyncStatusNotifier(async () => {
    if (fail) throw new Error("runner gone")
    return failing("offline", "The sync service cannot be reached.", "Check your connection.")
  })
  const ui = { notify: (message: string) => notices.push(message) }

  await notifier.changed("/repo", ui)
  expect(notices).toEqual([])

  fail = false
  await notifier.changed("/repo", ui)
  expect(notices).toEqual(["Memory sync is blocked. The sync service cannot be reached. Check your connection."])
})

test("#given sync recovers while another session is active #when the repo goes offline again #then the person still gets a new notice (omo #10637 review of #10958, LOW 1)", async () => {
  let status: EngineStatus = failing("offline", "The sync service cannot be reached.", "Check your connection.")
  const notices: string[] = []
  const notifier = createSyncStatusNotifier(async () => status)
  const ui = { notify: (message: string) => notices.push(message) }
  const deliver = (active: boolean) =>
    deliverSyncStatusChange({
      repo: "/repo",
      isActiveRepo: active,
      notifier,
      ui,
      refreshFooter: () => {},
      pushRpc: async () => {},
    })

  await deliver(true)
  status = { kind: "synced", at: 1, updatedWhileOffline: 0 }
  await deliver(false)
  status = failing("offline", "The sync service cannot be reached.", "Check your connection.")
  await deliver(true)

  expect(notices).toEqual([
    "Memory sync is blocked. The sync service cannot be reached. Check your connection.",
    "Memory sync is blocked. The sync service cannot be reached. Check your connection.",
  ])
})

test("#given a change for the active repo #when it is delivered #then the footer refreshes and the desktop push runs, and a non-active repo does neither (omo #10637 review of #10958 LOW 2, #10960 LOW 3)", async () => {
  const calls: string[] = []
  const notifier = createSyncStatusNotifier(async () => {
    throw new Error("runner gone")
  })
  const deliver = (active: boolean) =>
    deliverSyncStatusChange({
      repo: "/repo",
      isActiveRepo: active,
      notifier,
      ui: { notify: () => calls.push("notice") },
      refreshFooter: () => calls.push("footer"),
      pushRpc: async () => {
        calls.push("rpc")
      },
    })

  await deliver(false)
  expect(calls).toEqual([])
  await deliver(true)
  expect(calls).toEqual(["footer", "rpc"])
})

test.each([
  [
    "files held for being too large (#12284, #12392)",
    {
      kind: "held",
      at: 1,
      held: {
        since: 0,
        attempts: 1,
        failure: { kind: "oversized_item", keys: ["big.md"], stuck: [], limitBytes: 8388608, reason: "r", action: "a" },
      },
    } as const,
    SYNC_HELD_NOTICE_PREFIX,
  ],
  [
    "files held while a refused entry pauses sync (#12284)",
    {
      kind: "paused",
      seq: 1,
      code: "signature",
      held: {
        since: 0,
        attempts: 1,
        failure: { kind: "oversized_item", keys: ["big.md"], stuck: [], limitBytes: 8388608, reason: "r", action: "a" },
      },
    } as const,
    SYNC_HELD_NOTICE_PREFIX,
  ],
  [
    "a file kept back by its name (#15912)",
    { kind: "kept_back", files: [{ path: "CON.md", rule: "reserved-device-name" }], since: 0, at: 1 } as const,
    SYNC_HELD_NOTICE_PREFIX,
  ],
  [
    "a stranded lock",
    {
      kind: "failing",
      since: 0,
      attempts: 1,
      failure: { kind: "stranded_lock", paths: ["/m/.git/index.lock"], reason: "r", action: "a" },
    } as const,
    SYNC_BLOCKED_NOTICE_PREFIX,
  ],
  ["an expired sign-in", failing("auth_expired", "r", "a"), SYNC_BLOCKED_NOTICE_PREFIX],
])(
  "#given %s #when the status changes #then the notice opens with the prefix for its kind",
  async (_name, status, prefix) => {
    const notices: string[] = []
    const notifier = createSyncStatusNotifier(async () => status)
    await notifier.changed("/repo", { notify: (message) => notices.push(message) })
    expect(notices).toHaveLength(1)
    expect(notices[0]?.startsWith(`${prefix} `)).toBe(true)
  },
)

test.each([
  { errorClass: "GitCommandError", exitCode: 128, stage: "apply" },
  { errorClass: "Error", code: "EMFILE", stage: "capture" },
] as const)(
  "#given sync stops on an error the engine cannot name #when the notice is shown #then it carries every safe cause field (%o, #13635)",
  async (cause) => {
    const notices: string[] = []
    const notifier = createSyncStatusNotifier(async () => ({
      kind: "failing",
      since: 0,
      attempts: 1,
      failure: { kind: "unknown", reason: "r", action: "a", cause },
    }))

    await notifier.changed("/repo", { notify: (message) => notices.push(message) })

    expect(notices).toHaveLength(1)
    for (const value of Object.values(cause)) expect(notices[0]).toContain(String(value))
  },
)

test("#given an announced failure #when the engine stops because sync was turned off on this device #then nothing says sync is working again, and a later failure is announced afresh (#14093)", async () => {
  let status: EngineStatus | null = failing("offline", "Cannot reach the service.", "Check your connection.")
  const notices: Array<{ message: string; level: string }> = []
  const ui = { notify: (message: string, level: "info" | "warning" | "error") => notices.push({ message, level }) }
  const notifier = createSyncStatusNotifier(async () => status)
  await notifier.changed("/repo", ui)

  // A repo with no engine has no status at all: it did not recover.
  status = null
  await notifier.changed("/repo", ui)
  expect(notices.map((notice) => notice.message)).not.toContain(SYNC_RECOVERED_NOTICE)

  status = failing("offline", "Cannot reach the service.", "Check your connection.")
  await notifier.changed("/repo", ui)
  expect(notices).toEqual([
    { message: "Memory sync is blocked. Cannot reach the service. Check your connection.", level: "warning" },
    { message: "Memory sync is blocked. Cannot reach the service. Check your connection.", level: "warning" },
  ])
})
