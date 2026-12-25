// given / when / then
import { describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  createAccountFeature,
  createMultiAccountFeature,
  createSyncFeature,
  SECRET_REFUSAL,
  SYNC_NOTE,
  SYNC_NOT_ENABLED_ERROR,
  SYNC_PUSH_PATH_REQUIRED_ERROR,
  SYNC_STATE_UNREADABLE_REASON,
  type AccountPort,
  type SyncEnginePort,
  type SyncEngineStatus,
  type SyncFeatureDeps,
} from "../src/features/account.ts"
import { createFeatureContext } from "../src/kernel/context.ts"
import type { MicroFeature, Registration } from "../src/kernel/micro-feature.ts"
import { createFakeHost } from "../src/testing/fake-host.ts"

interface ToolDef {
  execute(args: Record<string, unknown>, ctx: { sessionID: string }): Promise<unknown>
}

function toolFrom(registration: Registration, name: string): ToolDef {
  const raw: unknown = registration.tools?.[name]
  if (typeof raw !== "object" || raw === null) throw new Error(`missing tool ${name}`)
  const execute = (raw as Record<string, unknown>)["execute"]
  if (typeof execute !== "function") throw new Error(`tool ${name} has no execute`)
  return { execute: execute as ToolDef["execute"] }
}

async function initFeature<T extends MicroFeature>(feature: T): Promise<Registration> {
  const composed = createFeatureContext({ client: createFakeHost(), directory: "/tmp", worktree: "/tmp" })
  return feature.init(composed.forFeature(feature))
}

describe("account microlith", () => {
  test("#given default stub port #when account_status #then signedIn false", async () => {
    // given
    const feature = createAccountFeature()
    const registration = await initFeature(feature)
    // when
    const out = await toolFrom(registration, "account_status").execute({}, { sessionID: "s1" })
    // then
    expect(out).toEqual({ signedIn: false })
    expect(feature.name).toBe("account")
    expect(feature.claims?.tools).toEqual(["account_status"])
  })

  test("#given injected port #when account_status #then status fields propagate", async () => {
    // given
    const port: AccountPort = {
      async status() {
        return { signedIn: true, provider: "omo", expiresAt: "2099-01-01T00:00:00Z" }
      },
    }
    const registration = await initFeature(createAccountFeature({ port }))
    // when
    const out = await toolFrom(registration, "account_status").execute({}, { sessionID: "s1" })
    // then
    expect(out).toEqual({ signedIn: true, provider: "omo", expiresAt: "2099-01-01T00:00:00Z" })
  })

  test("#given secret-named args #when account_status #then refused and value never echoed", async () => {
    // given
    const registration = await initFeature(createAccountFeature())
    const secretValue = "super-secret-value-123"
    for (const key of ["token", "secret", "password", "phrase"]) {
      // when
      const out = await toolFrom(registration, "account_status").execute(
        { [key]: secretValue },
        { sessionID: "s1" },
      )
      // then
      expect(out).toEqual({ error: SECRET_REFUSAL })
      expect(out).toEqual({ error: "secret refused in tool; use companion CLI with stdin/TTY" })
      expect(JSON.stringify(out)).not.toContain(secretValue)
    }
  })

  test("#given default multi-account #when account_profiles #then empty read-only list", async () => {
    // given
    const feature = createMultiAccountFeature()
    const registration = await initFeature(feature)
    // when
    const out = await toolFrom(registration, "account_profiles").execute({}, { sessionID: "s1" })
    // then
    expect(out).toEqual({ profiles: [] })
    expect(feature.name).toBe("multi-account")
    expect(feature.claims?.tools).toEqual(["account_profiles"])
  })

  test("#given injected profiles #when account_profiles #then list propagates", async () => {
    // given
    const port: AccountPort = {
      async status() {
        return { signedIn: true }
      },
      profiles: [{ id: "p1" }, { id: "p2" }],
    }
    const registration = await initFeature(createMultiAccountFeature({ port }))
    // when
    const out = await toolFrom(registration, "account_profiles").execute({}, { sessionID: "s1" })
    // then
    expect(out).toEqual({ profiles: [{ id: "p1" }, { id: "p2" }] })
  })
})

const FAKE_SHA = "a".repeat(64)
const FAKE_LAST_SYNC = {
  lastSyncAt: "2026-12-12T01:00:00.000Z",
  direction: "push" as const,
  path: "notes/fake.md",
  sha256: FAKE_SHA,
}

function fakeSyncEngine(status: SyncEngineStatus): {
  engine: SyncEnginePort
  pushCalls: string[]
  readonly pullCalls: number
} {
  const pushCalls: string[] = []
  let pullCalls = 0
  const engine: SyncEnginePort = {
    async status() {
      return status
    },
    async push(request) {
      pushCalls.push(request.path)
      return {
        spaceId: "space-1",
        path: request.path,
        sha256: FAKE_SHA,
        blobRel: "blobs/fake.enc.json",
        recipients: ["device-fake"],
      }
    },
    async pull() {
      pullCalls += 1
      return { spaceId: "space-1", path: "notes/fake.md", sha256: FAKE_SHA, senderID: "device-other" }
    },
  }
  return {
    engine,
    pushCalls,
    get pullCalls() {
      return pullCalls
    },
  }
}

function tmpSyncDeps(agentDir: string): SyncFeatureDeps {
  return {
    agentDir,
    syncStateDir: agentDir,
    transportDir: join(agentDir, "sync-transport"),
    repoDir: join(agentDir, "repo"),
  }
}

describe("sync microlith", () => {
  test("#given empty local sync state #when sync_status #then honestly disabled with reason and TTY note, push/pull claimed", async () => {
    // given
    const agentDir = mkdtempSync(join(tmpdir(), "omo-port-sync-"))
    try {
      const feature = createSyncFeature(tmpSyncDeps(agentDir))
      const registration = await initFeature(feature)
      // when
      const out = await toolFrom(registration, "sync_status").execute({}, { sessionID: "s1" })
      // then
      expect(out).toEqual({ enabled: false, reason: SYNC_NOT_ENABLED_ERROR, note: SYNC_NOTE })
      expect(SYNC_NOT_ENABLED_ERROR).toBe("sync not enabled; run omo-port sync enable in CLI")
      expect(out).toEqual({
        enabled: false,
        reason: "sync not enabled; run omo-port sync enable in CLI",
        note: "sync ceremonies are companion-CLI TTY-only (omo-port sync enable|approve|recover|ownership); in-plugin phrase display refuses",
      })
      expect(feature.name).toBe("sync")
      expect(feature.requires).toContain("memory")
      expect(feature.claims?.tools).toEqual(["sync_status", "sync_push", "sync_pull", "sync_enable", "sync_approve", "sync_recover"])
    } finally {
      rmSync(agentDir, { recursive: true, force: true })
    }
  })

  test("#given readable ceremony state and e2ee last-sync #when sync_status #then enabled with phase, deviceID, and lastSync", async () => {
    // given
    const agentDir = mkdtempSync(join(tmpdir(), "omo-port-sync-"))
    try {
      writeFileSync(
        join(agentDir, "sync-state.json"),
        `${JSON.stringify({
          enabled: true,
          phase: "approved",
          deviceID: "device-1",
          createdAt: "2026-12-12T00:00:00.000Z",
          trustPinFingerprint: "0123456789abcdef",
        })}\n`,
        "utf8",
      )
      writeFileSync(
        join(agentDir, "sync-e2ee-status.json"),
        `${JSON.stringify({ lastSyncAt: "2026-12-12T01:00:00.000Z", direction: "pull", path: "notes/x.md", sha256: "b".repeat(64) })}\n`,
        "utf8",
      )
      const registration = await initFeature(createSyncFeature(tmpSyncDeps(agentDir)))
      // when
      const out = await toolFrom(registration, "sync_status").execute({}, { sessionID: "s1" })
      // then
      expect(out).toEqual({
        enabled: true,
        phase: "approved",
        deviceID: "device-1",
        lastSync: { lastSyncAt: "2026-12-12T01:00:00.000Z", direction: "pull", path: "notes/x.md", sha256: "b".repeat(64) },
        note: SYNC_NOTE,
      })
    } finally {
      rmSync(agentDir, { recursive: true, force: true })
    }
  })

  test("#given unreadable ceremony state #when sync_status #then honestly disabled with unreadable reason", async () => {
    // given
    const agentDir = mkdtempSync(join(tmpdir(), "omo-port-sync-"))
    try {
      writeFileSync(join(agentDir, "sync-state.json"), "not json\n", "utf8")
      const registration = await initFeature(createSyncFeature(tmpSyncDeps(agentDir)))
      // when
      const out = await toolFrom(registration, "sync_status").execute({}, { sessionID: "s1" })
      // then
      expect(out).toEqual({ enabled: false, reason: SYNC_STATE_UNREADABLE_REASON, note: SYNC_NOTE })
    } finally {
      rmSync(agentDir, { recursive: true, force: true })
    }
  })

  test("#given only an e2ee space key #when sync_status #then enabled from the space key", async () => {
    // given
    const agentDir = mkdtempSync(join(tmpdir(), "omo-port-sync-"))
    try {
      writeFileSync(join(agentDir, "sync-space.json"), "{}\n", "utf8")
      const registration = await initFeature(createSyncFeature(tmpSyncDeps(agentDir)))
      // when
      const out = await toolFrom(registration, "sync_status").execute({}, { sessionID: "s1" })
      // then
      expect(out).toEqual({ enabled: true, note: SYNC_NOTE })
    } finally {
      rmSync(agentDir, { recursive: true, force: true })
    }
  })

  test("#given sync not enabled #when sync_push/sync_pull #then honest not-enabled error and the real engine never runs", async () => {
    // given
    const agentDir = mkdtempSync(join(tmpdir(), "omo-port-sync-"))
    try {
      const registration = await initFeature(createSyncFeature(tmpSyncDeps(agentDir)))
      // when
      const pushed = await toolFrom(registration, "sync_push").execute({ path: "notes/x.md" }, { sessionID: "s1" })
      const pulled = await toolFrom(registration, "sync_pull").execute({}, { sessionID: "s1" })
      // then
      expect(pushed).toEqual({ error: "sync not enabled; run omo-port sync enable in CLI" })
      expect(pulled).toEqual({ error: "sync not enabled; run omo-port sync enable in CLI" })
      // The gate precedes the engine: pushNoteSync would have minted a space key.
      expect(existsSync(join(agentDir, "sync-space.json"))).toBe(false)
    } finally {
      rmSync(agentDir, { recursive: true, force: true })
    }
  })

  test("#given fake engine injected via syncEngineFactory #when sync_status/push/pull #then delegates are recorded and results propagate", async () => {
    // given
    const fake = fakeSyncEngine({
      enabled: true,
      phase: "approved",
      deviceID: "device-fake",
      lastSync: FAKE_LAST_SYNC,
    })
    const registration = await initFeature(createSyncFeature({ syncEngineFactory: () => fake.engine }))
    // when
    const status = await toolFrom(registration, "sync_status").execute({}, { sessionID: "s1" })
    const pushed = await toolFrom(registration, "sync_push").execute({ path: "notes/fake.md" }, { sessionID: "s1" })
    const pulled = await toolFrom(registration, "sync_pull").execute({}, { sessionID: "s1" })
    // then
    expect(status).toEqual({
      enabled: true,
      phase: "approved",
      deviceID: "device-fake",
      lastSync: FAKE_LAST_SYNC,
      note: SYNC_NOTE,
    })
    expect(pushed).toEqual({
      pushed: true,
      path: "notes/fake.md",
      sha256: FAKE_SHA,
      spaceId: "space-1",
      blobRel: "blobs/fake.enc.json",
      recipients: ["device-fake"],
    })
    expect(pulled).toEqual({
      pulled: true,
      path: "notes/fake.md",
      sha256: FAKE_SHA,
      spaceId: "space-1",
      senderID: "device-other",
    })
    expect(fake.pushCalls).toEqual(["notes/fake.md"])
    expect(fake.pullCalls).toBe(1)
  })

  test("#given fake engine reporting disabled #when sync_push/sync_pull #then honest not-enabled error and no delegation", async () => {
    // given
    const fake = fakeSyncEngine({ enabled: false })
    const registration = await initFeature(createSyncFeature({ syncEngineFactory: () => fake.engine }))
    // when
    const pushed = await toolFrom(registration, "sync_push").execute({ path: "notes/fake.md" }, { sessionID: "s1" })
    const pulled = await toolFrom(registration, "sync_pull").execute({}, { sessionID: "s1" })
    // then
    expect(pushed).toEqual({ error: SYNC_NOT_ENABLED_ERROR })
    expect(pulled).toEqual({ error: SYNC_NOT_ENABLED_ERROR })
    expect(fake.pushCalls).toEqual([])
    expect(fake.pullCalls).toBe(0)
  })

  test("#given phrase arg to sync_push #when executed #then secret refusal wins, value not echoed, engine not called", async () => {
    // given
    const fake = fakeSyncEngine({ enabled: true })
    const registration = await initFeature(createSyncFeature({ syncEngineFactory: () => fake.engine }))
    const phrase = "correct horse battery staple"
    // when
    const out = await toolFrom(registration, "sync_push").execute({ path: "notes/fake.md", phrase }, { sessionID: "s1" })
    // then
    expect(out).toEqual({ error: SECRET_REFUSAL })
    expect(JSON.stringify(out)).not.toContain(phrase)
    expect(fake.pushCalls).toEqual([])
  })

  test("#given enabled fake engine and no note path #when sync_push #then path-required error; syncNotePath dep supplies the default", async () => {
    // given
    const fake = fakeSyncEngine({ enabled: true })
    const registration = await initFeature(createSyncFeature({ syncEngineFactory: () => fake.engine }))
    // when
    const out = await toolFrom(registration, "sync_push").execute({}, { sessionID: "s1" })
    // then
    expect(out).toEqual({ error: SYNC_PUSH_PATH_REQUIRED_ERROR })
    expect(fake.pushCalls).toEqual([])

    // given a syncNotePath dep
    const withDefault = await initFeature(
      createSyncFeature({ syncEngineFactory: () => fake.engine, syncNotePath: "notes/default.md" }),
    )
    // when sync_push without a path arg
    const defaulted = await toolFrom(withDefault, "sync_push").execute({}, { sessionID: "s1" })
    // then the dep path delegates
    expect(defaulted).toMatchObject({ pushed: true, path: "notes/default.md" })
    expect(fake.pushCalls).toEqual(["notes/default.md"])
  })

  test("#given sync ceremonies #when sync_enable/approve/recover #then every tool refuses", async () => {
    // given
    const registration = await initFeature(createSyncFeature())
    for (const name of ["sync_enable", "sync_approve", "sync_recover"]) {
      // when
      const out = (await toolFrom(registration, name).execute({}, { sessionID: "s1" })) as {
        enabled: boolean
        note: string
      }
      // then
      expect(out.enabled).toBe(false)
      expect(out.note).toBe(SYNC_NOTE)
    }
  })

  test("#given phrase arg to sync_enable #when executed #then secret refusal wins and value not echoed", async () => {
    // given
    const registration = await initFeature(createSyncFeature())
    const phrase = "correct horse battery staple"
    // when
    const out = await toolFrom(registration, "sync_enable").execute({ phrase }, { sessionID: "s1" })
    // then
    expect(out).toEqual({ error: "secret refused in tool; use companion CLI with stdin/TTY" })
    expect(JSON.stringify(out)).not.toContain(phrase)
  })
})
