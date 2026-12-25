// given / when / then
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  createLaneStoreInboxPort,
  createRealMigrateLanePort,
  createRealMigratePorts,
  migrateInboxTargetRef,
  runMigrateCli,
  type MigrateTermPort,
} from "../src/cli/migrate.ts"
import { migrate_run, readMigrateJournal, rollback, type MigrateRunDeps } from "../src/features/dori-migrate.ts"
import { createLane, enqueueInbox, listInbox, writeBrief } from "../src/features/dori-lane-store.ts"

const BASE = "http://opencode-target.test:4096"
const BRIEF = "Fix the login redirect bug.\nSecond line of the brief."

interface RecordedRequest {
  url: string
  method: string
  headers: Record<string, string>
  body: unknown
}

interface FakeReply {
  status: number
  body?: unknown
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function makeFakeFetch(handler: (req: RecordedRequest) => FakeReply) {
  const requests: RecordedRequest[] = []
  const fetchFn = (async (input: unknown, init?: RequestInit): Promise<Response> => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : isRecord(input) && typeof input["url"] === "string"
            ? input["url"]
            : String(input)
    const method = init?.method ?? "GET"
    const headers: Record<string, string> = {}
    if (Array.isArray(init?.headers)) {
      for (const [key, value] of init.headers) headers[key] = value
    } else if (isRecord(init?.headers)) {
      Object.assign(headers, init.headers)
    }
    let body: unknown
    if (typeof init?.body === "string") {
      try {
        body = JSON.parse(init.body) as unknown
      } catch {
        body = init.body
      }
    }
    const req: RecordedRequest = { url, method, headers, body }
    requests.push(req)
    const reply = handler(req)
    return new Response(reply.body !== undefined ? JSON.stringify(reply.body) : null, {
      status: reply.status,
      headers: { "Content-Type": "application/json" },
    })
  }) as unknown as typeof fetch
  return { fetchFn, requests }
}

// Measured opencode v2.5.1 serve shapes (see serve-api.txt probe):
// create POST /api/session {title} -> {data:{id}}, prompt
// POST /api/session/:id/prompt {text}, verify GETs under /api/session/:id,
// abort POST /api/session/:id/interrupt -> {interrupted:true}.
function makeOpencodeHandler(options: { failMessageStatus?: number } = {}): (req: RecordedRequest) => FakeReply {
  return (req) => {
    const path = req.url.slice(BASE.length)
    if (req.method === "GET" && path === "/api/session") {
      return { status: 200, body: { data: [{ id: "sess-1", title: "migrate:lane-a" }], cursor: { previous: null, next: null } } }
    }
    if (req.method === "POST" && path === "/api/session") {
      const title = isRecord(req.body) && typeof req.body["title"] === "string" ? req.body["title"] : undefined
      return { status: 200, body: { data: { id: "sess-1", ...(title !== undefined ? { title } : {}) } } }
    }
    if (req.method === "POST" && path === "/api/session/sess-1/prompt") {
      return options.failMessageStatus !== undefined
        ? { status: options.failMessageStatus, body: { error: "boom" } }
        : { status: 200, body: { data: { id: "msg-1", type: "user", payload: { text: isRecord(req.body) ? req.body["text"] : undefined } } } }
    }
    if (req.method === "POST" && path === "/api/session/sess-1/interrupt") return { status: 200, body: { interrupted: true } }
    if (req.method === "GET" && path === "/api/session/sess-1") return { status: 200, body: { data: { id: "sess-1" } } }
    if (req.method === "GET" && path === "/api/session/sess-1/message") {
      return {
        status: 200,
        body: {
          data: [
            { id: "msg-0", type: "user", text: "hi" },
            { id: "msg-1", type: "assistant", finish: "stop", time: { created: 1, completed: 2 } },
          ],
          cursor: { previous: null, next: null },
        },
      }
    }
    return { status: 404, body: { error: "not found" } }
  }
}

// Legacy v1-only server: /api/* answers 404, session routes live under /session.
function makeLegacyOpencodeHandler(): (req: RecordedRequest) => FakeReply {
  return (req) => {
    const path = req.url.slice(BASE.length)
    if (path.startsWith("/api/")) return { status: 404, body: { error: "not found" } }
    if (req.method === "GET" && path === "/session") return { status: 200, body: [] }
    if (req.method === "POST" && path === "/session") return { status: 200, body: { id: "sess-legacy" } }
    if (req.method === "POST" && path === "/session/sess-legacy/message") return { status: 200, body: { id: "msg-legacy" } }
    if (req.method === "POST" && path === "/session/sess-legacy/abort") return { status: 200, body: true }
    if (req.method === "GET" && path === "/session/sess-legacy") return { status: 200, body: { id: "sess-legacy" } }
    if (req.method === "GET" && path === "/session/sess-legacy/message") {
      return { status: 200, body: [{ role: "user" }, { role: "assistant", finish: "stop" }] }
    }
    return { status: 404, body: { error: "not found" } }
  }
}

function requestPaths(requests: readonly RecordedRequest[]): string[] {
  return requests.map((req) => `${req.method} ${req.url.slice(BASE.length)}`)
}

function messageText(req: RecordedRequest | undefined): string {
  if (req === undefined || !isRecord(req.body)) return ""
  if (typeof req.body["text"] === "string") return req.body["text"]
  if (!Array.isArray(req.body["parts"])) return ""
  const first: unknown = req.body["parts"][0]
  return isRecord(first) && typeof first["text"] === "string" ? first["text"] : ""
}

describe("real migrate delivery adapters", () => {
  let rootDir = ""
  let dataDir = ""
  let doriRoot = ""

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), "omo-port-migrate-delivery-"))
    dataDir = join(rootDir, "data")
    doriRoot = join(dataDir, "dori")
  })

  afterEach(() => {
    rmSync(rootDir, { recursive: true, force: true })
  })

  function seedLane(laneKey: string, brief?: string, inboxTexts: readonly string[] = []): void {
    createLane(doriRoot, { key: laneKey, placement: "web" })
    if (brief !== undefined) writeBrief(doriRoot, laneKey, brief)
    inboxTexts.forEach((text, index) => {
      enqueueInbox(doriRoot, laneKey, { id: `m${index + 1}`, text })
    })
  }

  function runDeps(
    lanePort: MigrateRunDeps["lanePort"],
    inboxPort: MigrateRunDeps["inboxPort"],
  ): MigrateRunDeps {
    return {
      lanePort,
      ...(inboxPort !== undefined ? { inboxPort } : {}),
      journalDir: join(dataDir, "dori", "migrations"),
      now: () => 0,
    }
  }

  test("#given a seeded lane and an opencode remote #when migrate_run runs through the real ports #then http stage/deliver/verify happen, journal completes, inbox re-points once", async () => {
    // given
    seedLane("lane-a", BRIEF, ["queued one", "queued two"])
    const token = "secret-token-123"
    const fake = makeFakeFetch(makeOpencodeHandler())
    const ports = createRealMigratePorts({
      dataDir,
      remotes: [{ name: "desk", kind: "opencode", baseUrl: BASE, headersEnv: "OMO_MIGRATE_TEST_TOKEN" }],
      fetchFn: fake.fetchFn,
      env: { OMO_MIGRATE_TEST_TOKEN: token },
      now: () => 0,
    })
    const deps = runDeps(ports.lanePort, ports.inboxPort)

    // when
    const result = await migrate_run(deps, { laneKey: "lane-a", from: "herdr", to: "opencode" })

    // then
    expect(result.ok).toBe(true)
    expect(result.status).toBe("done")
    expect(result.completedSteps).toEqual([
      "probe-target",
      "capture-handoff",
      "stage-target",
      "deliver-handoff",
      "move-inbox-marker",
      "verify-target",
    ])
    expect(requestPaths(fake.requests)).toEqual([
      "GET /api/session",
      "POST /api/session",
      "POST /api/session/sess-1/prompt",
      "GET /api/session/sess-1",
      "GET /api/session/sess-1/message",
    ])
    const createReq = fake.requests[1]
    expect(isRecord(createReq?.body) && createReq.body["title"]).toBe("migrate:lane-a")
    const text = messageText(fake.requests[2])
    expect(text).toContain("You are taking over lane lane-a migrated from herdr. Continue from the brief below.")
    expect(text).toContain(BRIEF)
    expect(fake.requests.every((req) => req.headers["Authorization"] === `Bearer ${token}`)).toBe(true)

    const records = readMigrateJournal(deps, "lane-a")
    expect(records[records.length - 1]?.type).toBe("done")
    expect(JSON.stringify(result)).not.toContain(token)
    expect(readFileSync(result.journalPath, "utf8")).not.toContain(token)

    expect(listInbox(doriRoot, "lane-a", { state: "queued" })).toHaveLength(0)
    const moved = listInbox(doriRoot, migrateInboxTargetRef("lane-a", "opencode"), { state: "queued" })
    expect(moved.map((entry) => entry.id)).toEqual(["m1", "m2"])
    expect(moved.every((entry) => entry["migratedFrom"] === "herdr" && entry["target"] === "opencode")).toBe(true)
    expect(moved.map((entry) => entry.text)).toEqual(["queued one", "queued two"])
  })

  test("#given two migrate runs against the same journal #when the second run executes #then the inbox marker moves exactly once", async () => {
    // given
    seedLane("lane-b", BRIEF, ["only queued"])
    const fake = makeFakeFetch(makeOpencodeHandler())
    const ports = createRealMigratePorts({
      dataDir,
      remotes: [{ name: "desk", kind: "opencode", baseUrl: BASE }],
      fetchFn: fake.fetchFn,
      now: () => 0,
    })
    const deps = runDeps(ports.lanePort, ports.inboxPort)
    const input = { laneKey: "lane-b", from: "herdr", to: "opencode" }

    // when
    const first = await migrate_run(deps, input)
    const second = await migrate_run(deps, input)

    // then
    expect(first.ok).toBe(true)
    expect(second.ok).toBe(true)
    expect(first.movedMarker).toBe(true)
    expect(second.stepOutcomes.filter((outcome) => outcome.step === "move-inbox-marker")).toEqual([
      expect.objectContaining({ status: "skipped" }),
    ])
    const moved = listInbox(doriRoot, migrateInboxTargetRef("lane-b", "opencode"), { state: "queued" })
    expect(moved.map((entry) => entry.id)).toEqual(["m1"])
    const markerSteps = readMigrateJournal(deps, "lane-b").filter(
      (record) => record.type === "step" && record.step === "move-inbox-marker",
    )
    expect(markerSteps.map((record) => record.status)).toEqual(["done", "skipped"])
  })

  test("#given a 500 on the message post #when migrate_run fails then rollback runs #then exit 3 at deliver and unstage aborts the staged session", async () => {
    // given
    seedLane("lane-c", BRIEF)
    const fake = makeFakeFetch(makeOpencodeHandler({ failMessageStatus: 500 }))
    const ports = createRealMigratePorts({
      dataDir,
      remotes: [{ name: "desk", kind: "opencode", baseUrl: BASE }],
      fetchFn: fake.fetchFn,
      now: () => 0,
    })
    const deps = runDeps(ports.lanePort, ports.inboxPort)

    // when
    const result = await migrate_run(deps, { laneKey: "lane-c", from: "herdr", to: "opencode" })

    // then
    expect(result.ok).toBe(false)
    expect(result.exitCode).toBe(3)
    expect(result.failedStep).toBe("deliver-handoff")
    expect(result.error).toContain("status 500")
    expect(result.completedSteps).toEqual(["probe-target", "capture-handoff", "stage-target"])

    // when (rollback)
    const rolled = await rollback(deps, { laneKey: "lane-c" })

    // then
    expect(rolled.ok).toBe(true)
    expect(rolled.rolledBack).toEqual(["unstage-target", "discard-handoff"])
    expect(requestPaths(fake.requests).filter((path) => path === "POST /api/session/sess-1/interrupt")).toHaveLength(1)
  })

  test("#given a completed migration #when rollback runs #then inbox restores first and abort happens exactly once", async () => {
    // given
    seedLane("lane-d", BRIEF, ["restore one", "restore two"])
    const fake = makeFakeFetch(makeOpencodeHandler())
    const ports = createRealMigratePorts({
      dataDir,
      remotes: [{ name: "desk", kind: "opencode", baseUrl: BASE }],
      fetchFn: fake.fetchFn,
      now: () => 0,
    })
    const deps = runDeps(ports.lanePort, ports.inboxPort)
    const result = await migrate_run(deps, { laneKey: "lane-d", from: "herdr", to: "opencode" })
    expect(result.ok).toBe(true)

    // when
    const rolled = await rollback(deps, { laneKey: "lane-d" })

    // then
    expect(rolled.ok).toBe(true)
    expect(rolled.rolledBack).toEqual(["restore-inbox-marker", "retract-handoff", "unstage-target", "discard-handoff"])
    expect(requestPaths(fake.requests).filter((path) => path === "POST /api/session/sess-1/interrupt")).toHaveLength(1)
    expect(listInbox(doriRoot, "lane-d", { state: "queued" }).map((entry) => entry.id)).toEqual(["m1", "m2"])
    expect(listInbox(doriRoot, migrateInboxTargetRef("lane-d", "opencode"), { state: "queued" })).toHaveLength(0)
    expect(existsSync(join(doriRoot, "inbox", "lane-d.forward.json"))).toBe(false)
  })

  test("#given a terminal target and a fake terminal port #when migrate_run runs #then run creates the terminal and send receives the handoff", async () => {
    // given
    seedLane("lane-e", BRIEF, ["term queued"])
    const runCalls: Array<{ name: string }> = []
    const sendCalls: Array<{ id: string; text: string }> = []
    const readCalls: Array<{ id: string }> = []
    const termPort: MigrateTermPort = {
      run: async (input) => {
        runCalls.push({ name: input.name })
        return { ok: true, id: "term-1", name: input.name }
      },
      send: async (input) => {
        sendCalls.push({ ...input })
        return { ok: true, id: input.id }
      },
      read: async (input) => {
        readCalls.push({ ...input })
        return { ok: true, id: input.id, text: "terminal screen" }
      },
      resolveBinary: () => "/fake/bin/hc",
    }
    const ports = createRealMigratePorts({ dataDir, termPort, now: () => 0 })
    const deps = runDeps(ports.lanePort, ports.inboxPort)

    // when
    const result = await migrate_run(deps, { laneKey: "lane-e", from: "opencode", to: "hc" })

    // then
    expect(result.ok).toBe(true)
    expect(runCalls).toEqual([{ name: "migrate-lane-e" }])
    expect(sendCalls).toHaveLength(1)
    expect(sendCalls[0]?.id).toBe("term-1")
    expect(sendCalls[0]?.text).toContain("You are taking over lane lane-e migrated from opencode. Continue from the brief below.")
    expect(sendCalls[0]?.text).toContain(BRIEF)
    expect(readCalls).toEqual([{ id: "term-1" }])
  })

  test("#given a lane with no brief #when migrate_run captures the handoff #then it fails explicit at capture-handoff before staging", async () => {
    // given
    seedLane("lane-f")
    const fake = makeFakeFetch(makeOpencodeHandler())
    const ports = createRealMigratePorts({
      dataDir,
      remotes: [{ name: "desk", kind: "opencode", baseUrl: BASE }],
      fetchFn: fake.fetchFn,
      now: () => 0,
    })
    const deps = runDeps(ports.lanePort, ports.inboxPort)

    // when
    const result = await migrate_run(deps, { laneKey: "lane-f", from: "herdr", to: "opencode" })

    // then
    expect(result.ok).toBe(false)
    expect(result.failedStep).toBe("capture-handoff")
    expect(result.error).toContain("brief")
    expect(result.error).toContain("lane-f")
    expect(requestPaths(fake.requests)).toEqual(["GET /api/session"])
  })

  test("#given a JSON headersEnv value #when the lane port probes #then the resolved headers are sent and never returned", async () => {
    // given
    const secret = "json-secret-9"
    const fake = makeFakeFetch((req) =>
      req.url === `${BASE}/api/session`
        ? { status: 200, body: { data: [], cursor: { previous: null, next: null } } }
        : { status: 404, body: { error: "not found" } },
    )
    const lanePort = createRealMigrateLanePort({
      dataDir,
      remotes: [{ name: "desk", kind: "opencode", baseUrl: BASE, headersEnv: "OMO_MIGRATE_TEST_HEADERS_JSON" }],
      fetchFn: fake.fetchFn,
      env: { OMO_MIGRATE_TEST_HEADERS_JSON: JSON.stringify({ "X-Api-Key": secret }) },
    })

    // when
    const probeResult = await lanePort.probe?.({ laneKey: "lane-g", kind: "opencode" })

    // then
    expect(probeResult).toEqual({ available: true })
    expect(fake.requests[0]?.headers["X-Api-Key"]).toBe(secret)
    expect(JSON.stringify(probeResult ?? {})).not.toContain(secret)
  })

  test("#given no opencode remote configured #when the lane port probes #then unavailable with the honest reason and no fetch", async () => {
    // given
    const fake = makeFakeFetch(() => {
      throw new Error("fetch must not be called")
    })
    const lanePort = createRealMigrateLanePort({ dataDir, fetchFn: fake.fetchFn })

    // when
    const probeResult = await lanePort.probe?.({ laneKey: "lane-h", kind: "opencode" })

    // then
    expect(probeResult).toEqual({ available: false, reason: "no opencode remote configured" })
    expect(fake.requests).toHaveLength(0)
  })

  test("#given a throwing fetch #when the lane port probes an opencode remote #then unavailable with a network reason, never a throw", async () => {
    // given
    const fake = makeFakeFetch(() => {
      throw new Error("socket gone")
    })
    const lanePort = createRealMigrateLanePort({
      dataDir,
      remotes: [{ name: "desk", kind: "opencode", baseUrl: BASE }],
      fetchFn: fake.fetchFn,
    })

    // when
    const probeResult = await lanePort.probe?.({ laneKey: "lane-i", kind: "opencode" })

    // then
    expect(isRecord(probeResult) && probeResult["available"]).toBe(false)
    expect(isRecord(probeResult) && typeof probeResult["reason"] === "string" ? probeResult["reason"] : "").toContain(
      "network error",
    )
  })

  test("#given a terminal port without run #when migrate_run stages a terminal target #then it fails explicit at stage-target", async () => {
    // given
    seedLane("lane-j", BRIEF)
    const sendCalls: Array<{ id: string; text: string }> = []
    const termPort: MigrateTermPort = {
      send: async (input) => {
        sendCalls.push({ ...input })
        return { ok: true, id: input.id }
      },
      resolveBinary: () => "/fake/bin/hc",
    }
    const ports = createRealMigratePorts({ dataDir, termPort, now: () => 0 })
    const deps = runDeps(ports.lanePort, ports.inboxPort)

    // when
    const result = await migrate_run(deps, { laneKey: "lane-j", from: "opencode", to: "hc" })

    // then
    expect(result.ok).toBe(false)
    expect(result.failedStep).toBe("stage-target")
    expect(result.error).toContain("no run method")
    expect(sendCalls).toHaveLength(0)
  })

  test("#given factory ports wired as runMigrateCli deps #when the CLI runs a migration #then exit 0 with done lines", async () => {
    // given
    seedLane("lane-k", BRIEF)
    const fake = makeFakeFetch(makeOpencodeHandler())
    const ports = createRealMigratePorts({
      dataDir,
      remotes: [{ name: "desk", kind: "opencode", baseUrl: BASE }],
      fetchFn: fake.fetchFn,
      now: () => 0,
    })

    // when
    const cli = await runMigrateCli(["--lane", "lane-k", "--from", "herdr", "--to", "opencode"], {
      lanePort: ports.lanePort,
      inboxPort: ports.inboxPort,
      journalDir: join(dataDir, "dori", "migrations"),
      dataDir,
    })

    // then
    expect(cli.code).toBe(0)
    expect(cli.lines[cli.lines.length - 1]).toContain("migrate: done")
    expect(requestPaths(fake.requests)).toContain("POST /api/session/sess-1/prompt")
  })

  test("#given the lane store inbox port alone #when queued entries are seeded #then listQueued reads them from the store", async () => {
    // given
    seedLane("lane-l", BRIEF, ["direct queued"])
    const inboxPort = createLaneStoreInboxPort({ dataDir, now: () => 0 })

    // when
    const queued = await inboxPort.listQueued?.("lane-l")

    // then
    expect(queued?.map((entry) => entry["text"])).toEqual(["direct queued"])
  })

  test("#given a legacy v1-only server #when migrate_run runs #then probe and create fall back to /session shapes and the run completes", async () => {
    // given
    seedLane("lane-m", BRIEF, ["legacy queued"])
    const fake = makeFakeFetch(makeLegacyOpencodeHandler())
    const ports = createRealMigratePorts({
      dataDir,
      remotes: [{ name: "desk", kind: "opencode", baseUrl: BASE }],
      fetchFn: fake.fetchFn,
      now: () => 0,
    })
    const deps = runDeps(ports.lanePort, ports.inboxPort)

    // when
    const result = await migrate_run(deps, { laneKey: "lane-m", from: "herdr", to: "opencode" })

    // then
    expect(result.ok).toBe(true)
    expect(result.status).toBe("done")
    expect(requestPaths(fake.requests)).toEqual([
      "GET /api/session",
      "GET /session",
      "POST /session",
      "POST /session/sess-legacy/message",
      "GET /session/sess-legacy",
      "GET /session/sess-legacy/message",
    ])
    expect(messageText(fake.requests[3])).toContain(BRIEF)
    const moved = listInbox(doriRoot, migrateInboxTargetRef("lane-m", "opencode"), { state: "queued" })
    expect(moved.map((entry) => entry.id)).toEqual(["m1"])
  })

  test("#given a v2 list but a 405 on v2 create #when stage-target runs #then it falls back to POST /session and delivers with v1 parts", async () => {
    // given
    seedLane("lane-n", BRIEF)
    const legacy = makeLegacyOpencodeHandler()
    const fake = makeFakeFetch((req) => {
      const path = req.url.slice(BASE.length)
      if (req.method === "GET" && path === "/api/session") {
        return { status: 200, body: { data: [], cursor: { previous: null, next: null } } }
      }
      if (req.method === "POST" && path === "/api/session") return { status: 405, body: { error: "method not allowed" } }
      return legacy(req)
    })
    const ports = createRealMigratePorts({
      dataDir,
      remotes: [{ name: "desk", kind: "opencode", baseUrl: BASE }],
      fetchFn: fake.fetchFn,
      now: () => 0,
    })
    const deps = runDeps(ports.lanePort, ports.inboxPort)

    // when
    const result = await migrate_run(deps, { laneKey: "lane-n", from: "herdr", to: "opencode" })

    // then
    expect(result.ok).toBe(true)
    expect(requestPaths(fake.requests)).toEqual([
      "GET /api/session",
      "POST /api/session",
      "POST /session",
      "POST /session/sess-legacy/message",
      "GET /session/sess-legacy",
      "GET /session/sess-legacy/message",
    ])
  })

  test("#given a passwordEnv remote #when the lane port runs #then requests carry Basic opencode:<pw> from the env value and the password never appears in results or the journal", async () => {
    // given
    seedLane("lane-o", BRIEF, ["pw queued"])
    const password = "pw-fixture-1"
    const fake = makeFakeFetch(makeOpencodeHandler())
    const ports = createRealMigratePorts({
      dataDir,
      remotes: [{ name: "desk", kind: "opencode", baseUrl: BASE, passwordEnv: "OMO_SERVE_PW" }],
      fetchFn: fake.fetchFn,
      env: { OMO_SERVE_PW: password },
      now: () => 0,
    })
    const deps = runDeps(ports.lanePort, ports.inboxPort)

    // when
    const result = await migrate_run(deps, { laneKey: "lane-o", from: "herdr", to: "opencode" })

    // then
    expect(result.ok).toBe(true)
    const expected = `Basic ${Buffer.from(`opencode:${password}`, "utf8").toString("base64")}`
    expect(fake.requests.every((req) => req.headers["Authorization"] === expected)).toBe(true)
    expect(JSON.stringify(result)).not.toContain(password)
    expect(readFileSync(result.journalPath, "utf8")).not.toContain(password)

    // and a custom username is honored on the probe path
    const fake2 = makeFakeFetch(makeOpencodeHandler())
    const lanePort = createRealMigrateLanePort({
      dataDir,
      remotes: [{ name: "desk", kind: "opencode", baseUrl: BASE, passwordEnv: "OMO_SERVE_PW", username: "svc" }],
      fetchFn: fake2.fetchFn,
      env: { OMO_SERVE_PW: password },
    })
    const probeResult = await lanePort.probe?.({ laneKey: "lane-o2", kind: "opencode" })
    expect(probeResult).toEqual({ available: true })
    expect(fake2.requests[0]?.headers["Authorization"]).toBe(
      `Basic ${Buffer.from(`svc:${password}`, "utf8").toString("base64")}`,
    )
  })
})
