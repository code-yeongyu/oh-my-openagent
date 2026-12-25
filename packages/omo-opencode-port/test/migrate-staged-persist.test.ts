// given / when / then
// WHATS-NOT-DONE gap 4 (rollback half): a staged migrate target persists
// to disk, so a FRESH factory instance can still abort it on rollback.

import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  createRealMigrateLanePort,
  migrateStagedStatePath,
} from "../src/cli/migrate.ts"
import { createLane, writeBrief } from "../src/features/dori-lane-store.ts"

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const BASE = "https://local.test"

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
}

function makeFetch(requests: string[]): typeof fetch {
  return (async (url: unknown, init?: RequestInit) => {
    const href = String(url)
    const path = href.slice(BASE.length)
    const method = init?.method ?? "GET"
    requests.push(`${method} ${path}`)
    if (method === "GET" && path === "/api/session") return jsonResponse({ data: [] })
    if (method === "POST" && path === "/api/session") return jsonResponse({ data: { id: "sess-9" } })
    if (method === "POST" && path === "/api/session/sess-9/prompt") return jsonResponse({ data: { id: "msg-1" } })
    if (method === "POST" && path === "/api/session/sess-9/interrupt") return jsonResponse({ interrupted: true })
    if (method === "GET" && path === "/api/session/sess-9") return jsonResponse({ data: { id: "sess-9" } })
    if (method === "GET" && path === "/api/session/sess-9/message") return jsonResponse({ data: [] })
    return jsonResponse({ error: "not found" }, 404)
  }) as unknown as typeof fetch
}

describe("persisted staged migrate target", () => {
  test("#given a staged opencode target #when a fresh factory rolls back #then the session is interrupted and the record cleared", async () => {
    // given
    const dataDir = makeTempDir("migrate-persist-data-")
    const doriDir = join(dataDir, "dori")
    createLane(doriDir, { key: "mig-lane", placement: "web", status: "working" }, { now: 1_700_000_000_000 })
    writeBrief(doriDir, "mig-lane", "Placement: web\n\nDo the thing.\n")
    const remotes = [{ name: "local", kind: "opencode", baseUrl: BASE }]
    const requests: string[] = []
    const fetchFn = makeFetch(requests)
    const first = createRealMigrateLanePort({ dataDir, remotes, fetchFn })
    const stepInput = (step: string) => ({
      laneKey: "mig-lane",
      from: "hc" as const,
      to: "opencode" as const,
      kind: "opencode" as const,
      step,
      inverse: null,
    })

    // when: probe + capture + stage through the first factory instance
    await first.executeStep?.(stepInput("probe-target"))
    await first.executeStep?.(stepInput("capture-handoff"))
    await first.executeStep?.(stepInput("stage-target"))

    // then: the staged record is on disk and the v2 create path was used
    expect(existsSync(migrateStagedStatePath(dataDir, "mig-lane"))).toBe(true)
    expect(requests).toContain("POST /api/session")
    expect(requests).not.toContain("POST /session")

    // when: a brand-new factory instance (fresh process) rolls back
    const fresh = createRealMigrateLanePort({ dataDir, remotes, fetchFn })
    await fresh.rollbackStep?.({ ...stepInput("unstage-target"), rollback: true })

    // then: the staged session was interrupted over HTTP and the record cleared
    expect(requests).toContain("POST /api/session/sess-9/interrupt")
    expect(existsSync(migrateStagedStatePath(dataDir, "mig-lane"))).toBe(false)
  })
})
