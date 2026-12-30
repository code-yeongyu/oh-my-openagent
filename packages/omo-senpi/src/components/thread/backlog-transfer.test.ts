import { Database, type Statement } from "bun:sqlite"
import { randomUUID } from "node:crypto"
import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import type { OmoPrincipal } from "../omo-sdk/contract"
import { threadsNamespace } from "../omo-sdk/root/threads"
import { TARGET_MAX_MESSAGES } from "./gateway/constants"
import { gatewayDatabasePath } from "./gateway/paths"
import { receiptDigest } from "./gateway/receipt-storage-key"
import { createGatewayStore, type GatewayStore } from "./gateway/store"
import { createThreadSdk, type ThreadSdk } from "./sdk"
import type { ThreadHost, ThreadHostSession } from "./tools"

// omo#15187: a seat taken over while its old session is parked hands the old session's pending deliveries on (move) or
// drops them (cancel), through the SDK, without loading that session. Only a script or a person may ask; `caller` is a
// label kept with the answer.

const BUSY_SOCKET = "/tmp/t-15187busy0000000.sock"
const directories: string[] = []
const sdks: ThreadSdk[] = []
const stores: GatewayStore[] = []
afterEach(async () => {
  await Promise.all(sdks.splice(0).map((sdk) => sdk.dispose()))
  // The SDK borrows the store it was given and never disposes it; an open store keeps its database files locked, so on
  // Windows removing the directory failed EBUSY whenever its worker had not retired yet (#15187).
  await Promise.all(stores.splice(0).map((store) => store.dispose()))
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function seats(files: Readonly<Record<string, string>>, live: readonly ThreadHostSession[] = []) {
  const agentDir = mkdtempSync(join(tmpdir(), "thread-backlog-"))
  directories.push(agentDir)
  const sessionsDir = join(agentDir, "sessions", "--fixture--")
  mkdirSync(sessionsDir, { recursive: true })
  for (const [id, name] of Object.entries(files))
    writeFileSync(
      join(sessionsDir, `epoch_${id}.jsonl`),
      [
        { type: "session", id, cwd: process.cwd(), timestamp: "2026-11-27T00:00:00Z" },
        { type: "session_info", name, timestamp: "2026-11-27T00:00:01Z" },
      ]
        .map((line) => JSON.stringify(line))
        .join("\n") + "\n",
    )
  const unused = async (): Promise<never> => {
    throw new Error("not used by the backlog call")
  }
  const host: ThreadHost = {
    socket: "/tmp/thread-backlog-legacy.sock",
    listSessions: async () => [...live],
    listView: async () => ({
      sessions: live,
      hosts: live.map((session) => ({
        socket: session.socket ?? BUSY_SOCKET,
        list_sessions: { sessions: [session] },
        endpoint_kind: "tui" as const,
        alive: true as const,
      })),
      disk: [],
    }),
    openSession: unused,
    getMessages: unused,
    getState: async () => ({ isStreaming: true }),
    prompt: unused,
    interrupt: unused,
    setSessionName: unused,
    setModel: unused,
    getAvailableModels: unused,
    setThinkingLevel: unused,
    getAvailableThinkingLevels: unused,
    gateway: { wake: async () => ({ admitted: [] }), releaseSession: unused },
  }
  const store: GatewayStore = createGatewayStore({ agentDir })
  stores.push(store)
  const sdk = createThreadSdk({ agentDir, cwd: process.cwd(), uid: 501, user: "qa-user", host, store })
  sdks.push(sdk)
  return { agentDir, sdk, store }
}

async function queue(sdk: ThreadSdk, thread: string, texts: readonly string[]): Promise<string[]> {
  const ids: string[] = []
  for (const [index, text] of texts.entries()) {
    const sent = await sdk.send({ thread, text, idempotency_key: `${thread}-k${index}` })
    if (sent.kind !== "ok" || sent.delivery_id === undefined)
      throw new Error(`seeding ${thread} failed: ${JSON.stringify(sent)}`)
    ids.push(sent.delivery_id)
  }
  return ids
}

async function queued(store: GatewayStore, thread: string) {
  return (await store.list({ target_durable_id: thread }))
    .filter((row) => row.state === "queued")
    .sort((left, right) => left.seq - right.seq)
    .map((row) => ({ id: row.delivery_id, sender: row.sender, body: row.body }))
}

// Runs `work` on its own connection to the gateway database and closes it for good: every statement is finalized and
// close(true) throws if the connection stays open. An open handle keeps the files locked, so on Windows the test's
// directory could not be removed (EBUSY, #15187); bun:sqlite's cached `query()` statements leave a connection open.
function withGatewayDb<T>(
  agentDir: string,
  readonly: boolean,
  work: (db: Database, prepare: (sql: string) => Statement) => T,
): T {
  const db = new Database(gatewayDatabasePath(agentDir), readonly ? { readonly: true } : {})
  const statements: Statement[] = []
  try {
    return work(db, (sql) => {
      const statement = db.prepare(sql)
      statements.push(statement)
      return statement
    })
  } finally {
    for (const statement of statements) statement.finalize()
    db.close(true)
  }
}

// Copies a seat's one real queued row `count` times in ONE transaction: what queue() would take ~150 real sends to
// build, which on Windows ran past the test's limit and left the seeding loop writing into a disposed store (#15187).
function copyQueued(agentDir: string, thread: string, count: number): void {
  withGatewayDb(agentDir, false, (db, prepare) => {
    prepare("PRAGMA busy_timeout = 5000").run()
    const template = prepare(
      "SELECT * FROM deliveries WHERE target_durable_id = ? AND state = 'queued' ORDER BY seq LIMIT 1",
    ).get(thread) as Record<string, string | number | null> | null
    if (template === null) throw new Error(`no queued row on ${thread} to copy`)
    const { top } = prepare("SELECT MAX(seq) AS top FROM deliveries WHERE target_durable_id = ?").get(thread) as {
      top: number
    }
    const columns = Object.keys(template)
    const insert = prepare(
      `INSERT INTO deliveries (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
    )
    const advance = prepare("UPDATE session_meta SET next_seq = ? WHERE durable_id = ?")
    db.transaction(() => {
      for (let index = 1; index <= count; index++) {
        const body = `${thread}-copy-${index}`
        const row: Record<string, string | number | null> = {
          ...template,
          delivery_id: randomUUID(),
          seq: top + index,
          body,
          bytes: Buffer.byteLength(body),
        }
        insert.run(...columns.map((column) => row[column] ?? null))
      }
      // The store allocates a target's next seq from session_meta, so the copies move it past themselves.
      advance.run(top + count + 1, thread)
    })()
  })
}

function receiptRows(agentDir: string, operation: string) {
  return withGatewayDb(
    agentDir,
    true,
    (_db, prepare) =>
      prepare(
        "SELECT hex(idempotency_key) AS idempotency_key, delivery_id, result FROM receipts WHERE operation = ? ORDER BY idempotency_key",
      ).all(operation) as { idempotency_key: string; delivery_id: string | null; result: string | null }[],
  )
}

describe("thread SDK backlog: cancel or move the pending deliveries of an unloaded session (#15187)", () => {
  test("#given a parked seat with 3 pending deliveries #when a script moves them to the new seat #then the source holds 0 and the destination the same 3 in order, sender and idempotency key kept, and a repeat replays", async () => {
    const { agentDir, sdk, store } = seats({ "dur-old": "lead", "dur-new": "lead" })
    const ids = await queue(sdk, "dur-old", ["m1", "m2", "m3"])
    const request = {
      thread: "dur-old",
      caller: "takeover-script",
      action: "move",
      destination: "dur-new",
      idempotency_key: "takeover-1",
    } as const

    const moved = await sdk.backlog(request)

    expect(moved).toMatchObject({ kind: "ok", thread: "dur-old", action: "move", destination: "dur-new" })
    if (moved.kind !== "ok" || moved.action !== "move") throw new Error(`move failed: ${JSON.stringify(moved)}`)
    const pairs = moved.moved
    expect(pairs.map((pair) => pair.delivery_id)).toEqual(ids)
    expect(await queued(store, "dur-old")).toEqual([])
    const landed = await queued(store, "dur-new")
    expect(landed).toEqual(
      pairs.map((pair, index) => ({ id: pair.new_delivery_id, sender: "cli:501", body: `m${index + 1}` })),
    )
    // Each send's idempotency key now names its moved line, so the sender's retry finds the line where it went.
    expect(
      receiptRows(agentDir, "deliver").map(({ idempotency_key, delivery_id }) => ({ idempotency_key, delivery_id })),
    ).toEqual(
      pairs
        .map((pair, index) => ({
          idempotency_key: receiptDigest("cli:501", "deliver", `dur-old-k${index}`).toString("hex").toUpperCase(),
          delivery_id: pair.new_delivery_id,
        }))
        .sort((a, b) => a.idempotency_key.localeCompare(b.idempotency_key)),
    )
    // The caller is a label kept with the recorded answer, never part of the answer itself.
    const [recorded] = receiptRows(agentDir, "backlog_transfer")
    expect(JSON.parse(recorded?.result ?? "null")).toMatchObject({ action: "move", caller: "takeover-script" })
    expect(moved).not.toHaveProperty("caller")

    const again = await sdk.backlog(request)
    expect(again).toEqual({ ...moved, deduplicated: true } as typeof again)
    expect(await queued(store, "dur-new")).toEqual(landed)
    expect(await sdk.backlog({ ...request, destination: "dur-old-x" })).toMatchObject({
      kind: "error",
      error: { code: "not_found" },
    })
    expect(await sdk.backlog({ ...request, caller: "someone-else" })).toMatchObject({
      kind: "error",
      error: { code: "idempotency_conflict" },
    })
  })

  test("#given a parked seat with pending deliveries #when a script cancels its backlog #then the cancelled ids come back and the seat holds nothing pending", async () => {
    const { sdk, store } = seats({ "dur-old": "lead" })
    const ids = await queue(sdk, "dur-old", ["m1", "m2"])

    const cancelled = await sdk.backlog({
      thread: "dur-old",
      caller: "operator",
      action: "cancel",
      idempotency_key: "cancel-1",
    })

    expect(cancelled).toEqual({ kind: "ok", thread: "dur-old", action: "cancel", cancelled: ids, deduplicated: false })
    expect(await queued(store, "dur-old")).toEqual([])
  })

  test("#given a session, a connector and the service #when each asks to move a backlog #then each is refused caller_context_missing and nothing changes", async () => {
    const { agentDir, sdk, store } = seats({ "dur-old": "lead", "dur-new": "lead" })
    await queue(sdk, "dur-old", ["m1", "m2"])
    const before = await queued(store, "dur-old")
    const principals: readonly OmoPrincipal[] = [
      { kind: "session", session_id: "dur-new" },
      { kind: "connector", binding: "b-1" },
      { kind: "service" },
    ]

    for (const principal of principals) {
      const namespace = threadsNamespace({
        agentDir,
        cwd: process.cwd(),
        uid: 501,
        user: "qa-user",
        env: {},
        principal,
      })
      const refused = await namespace.backlog({
        thread: "dur-old",
        caller: "dur-new",
        action: "move",
        destination: "dur-new",
        idempotency_key: `${principal.kind}-1`,
      })
      expect([principal.kind, refused]).toMatchObject([
        principal.kind,
        { kind: "error", error: { code: "caller_context_missing" } },
      ])
    }
    expect(await queued(store, "dur-old")).toEqual(before)
    expect(await queued(store, "dur-new")).toEqual([])
  })

  test(`#given a seat holding more than ${TARGET_MAX_MESSAGES} queued deliveries #when a script moves them #then queue_full is answered and nothing changes`, async () => {
    // A move applies no destination cap, so a seat can come to hold more than the cap. dur-full is brought to exactly the
    // cap from one real send (the rest copied in one transaction), then one real backlog is moved onto it and accepted.
    const { agentDir, sdk, store } = seats({ "dur-full": "full", "dur-next": "next", "dur-side": "side" })
    await queue(sdk, "dur-full", ["full-0"])
    copyQueued(agentDir, "dur-full", TARGET_MAX_MESSAGES - 1)
    expect((await queued(store, "dur-full")).length).toBe(TARGET_MAX_MESSAGES)
    await queue(
      sdk,
      "dur-side",
      Array.from({ length: 7 }, (_, index) => `side-${index}`),
    )
    expect(
      await sdk.backlog({
        thread: "dur-side",
        caller: "operator",
        action: "move",
        destination: "dur-full",
        idempotency_key: "fill-side",
      }),
    ).toMatchObject({ kind: "ok" })
    const before = await queued(store, "dur-full")
    expect(before.length).toBeGreaterThan(TARGET_MAX_MESSAGES)

    const refused = await sdk.backlog({
      thread: "dur-full",
      caller: "operator",
      action: "move",
      destination: "dur-next",
      idempotency_key: "full-1",
    })

    expect(refused).toMatchObject({ kind: "error", error: { code: "queue_full" } })
    expect(await queued(store, "dur-full")).toEqual(before)
    expect(await queued(store, "dur-next")).toEqual([])
  })

  test("#given the seat's old session is loaded and mid-turn #when a script moves the backlog #then turn_active is answered and nothing changes", async () => {
    const busy: ThreadHostSession = {
      sessionId: "dur-busy",
      durableSessionId: "dur-busy",
      cwd: process.cwd(),
      name: "busy",
      status: "open",
      activity: "running",
      socket: BUSY_SOCKET,
      endpoint_kind: "tui",
    }
    const { sdk, store } = seats({ "dur-busy": "busy", "dur-busy-new": "busy" }, [busy])
    await queue(sdk, "dur-busy", ["m1", "m2"])
    const before = await queued(store, "dur-busy")
    expect(before).toHaveLength(2)

    const refused = await sdk.backlog({
      thread: "dur-busy",
      caller: "operator",
      action: "move",
      destination: "dur-busy-new",
      idempotency_key: "busy-1",
    })

    expect(refused).toMatchObject({ kind: "error", error: { code: "turn_active" } })
    expect(await queued(store, "dur-busy")).toEqual(before)
    expect(await queued(store, "dur-busy-new")).toEqual([])
  })
})
