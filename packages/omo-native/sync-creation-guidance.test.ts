import { describe, expect, test } from "bun:test"
import { phraseKeyBlockersOf } from "../memory-core/src/sync/genesis/phrase-gate"
import { describePhraseBlocker, updateDeviceFirst } from "./sync-creation-guidance"

describe("phrase blocker guidance (#16125)", () => {
  test("#given older_client reason #when rendered #then names device kind and older than 5.1.74", () => {
    const line = describePhraseBlocker({
      label: "WorkPC",
      kind: "desktop",
      platform: "windows",
      lastSyncAt: "2026-11-20T12:00:00.000Z",
      reason: "older_client",
    })
    expect(line).toContain("WorkPC (desktop app)")
    expect(line).toContain("older than 5.1.74")
  })

  test("#given never_synced reason #when rendered #then never claims older than 5.1.74 and points to omo account devices revoke", () => {
    const line = describePhraseBlocker({
      label: "WorkPC",
      kind: "cli",
      platform: "windows",
      lastSyncAt: "2026-11-20T12:00:00.000Z",
      reason: "never_synced",
    })
    expect(line).toContain("WorkPC (CLI)")
    expect(line).toContain("hasn't synced since 2026-11-20")
    expect(line).toContain("`omo account devices revoke <id>`")
    expect(line).not.toContain("5.1.74")
  })

  test("#given duplicate_record reason #when rendered #then names second record and revoke instructions without claiming version", () => {
    const line = describePhraseBlocker({
      label: "WorkPC",
      kind: "cli",
      platform: "windows",
      lastSyncAt: "2026-11-18T00:00:00.000Z",
      reason: "duplicate_record",
    })
    expect(line).toContain("WorkPC (CLI)")
    expect(line).toContain("second record with this name")
    expect(line).toContain("2026-11-18")
    expect(line).toContain("`omo account devices revoke <id>`")
    expect(line).not.toContain("5.1.74")
  })

  test("#given no reason from an older server or legacy label fallback #when rendered #then never fabricates older than 5.1.74", () => {
    const fromOldServer = describePhraseBlocker({
      label: "LegacyPC",
      kind: "desktop",
      platform: "windows",
      lastSyncAt: "2026-11-15T00:00:00.000Z",
    })
    expect(fromOldServer).toContain("LegacyPC (desktop app)")
    expect(fromOldServer).toContain("`omo account devices revoke <id>`")
    expect(fromOldServer).not.toContain("5.1.74")

    const fallback = updateDeviceFirst("LegacyPC")
    expect(fallback).toContain("`omo account devices revoke <id>`")
    expect(fallback).not.toContain("5.1.74")
  })

  test("#given wire payloads with valid and unknown reasons #when decoded #then valid reasons survive and unknown ones drop cleanly", () => {
    const decoded = phraseKeyBlockersOf([
      {
        label: "A",
        kind: "cli",
        platform: "windows",
        last_sync_at: "2026-11-20T00:00:00.000Z",
        reason: "never_synced",
      },
      {
        label: "B",
        kind: "desktop",
        platform: "windows",
        lastSyncAt: "2026-11-20T00:00:00.000Z",
        reason: "future_reason",
      },
    ])
    expect(decoded).toEqual([
      { label: "A", kind: "cli", platform: "windows", lastSyncAt: "2026-11-20T00:00:00.000Z", reason: "never_synced" },
      { label: "B", kind: "desktop", platform: "windows", lastSyncAt: "2026-11-20T00:00:00.000Z" },
    ])
  })
})
