import { Database } from "bun:sqlite"
import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createThreadComponent } from "./component"
import { gatewayDatabasePath } from "./gateway/paths"
import { renderDeliveryText } from "./gateway/provenance"
import { createGatewayStore, type GatewayStore } from "./gateway/store"
import type { ThreadHost, ThreadHostSession } from "./tools"

// #15221 row 25 (slice C), the receiving end at the component boundary: when senpi admits a delivery into a session
// (`external_message_admitted`) and its header carries `notice=`, the session's component passes the same notice on to
// that session's opener, once per delivery id. An ordinary delivery passes nothing on.

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

const session = (durable: string): ThreadHostSession => ({
  sessionId: `route-${durable}`,
  durableSessionId: durable,
  cwd: process.cwd(),
  name: durable,
  status: "open",
})

function host(sessions: ThreadHostSession[]): ThreadHost {
  const unused = async (): Promise<never> => {
    throw new Error("unused host operation")
  }
  return {
    socket: "/tmp/thread-notice-forward.sock",
    listSessions: async () => sessions,
    openSession: unused,
    getMessages: async () => [],
    getState: async () => ({ isStreaming: false }),
    prompt: unused,
    interrupt: unused,
    setSessionName: unused,
    setModel: unused,
    getAvailableModels: unused,
    setThinkingLevel: unused,
    getAvailableThinkingLevels: unused,
  } as ThreadHost
}

type Handler = (payload: unknown, ctx?: unknown) => unknown

function lead(agentDir: string, store: GatewayStore) {
  const handlers = new Map<string, Handler[]>()
  const warnings: string[] = []
  const pi = {
    cwd: process.cwd(),
    registerTool() {},
    on(event: string, handler: Handler) {
      handlers.set(event, [...(handlers.get(event) ?? []), handler])
    },
    registerCommand() {},
    registerFlag() {},
    getFlag: () => undefined,
    sendMessage() {},
    sendUserMessage() {},
  }
  createThreadComponent({
    host: host([session("root"), session("lead")]),
    stateDirectory: join(agentDir, "state"),
    agentDir: () => agentDir,
    store,
  }).register(
    pi as never,
    {
      logger: { info() {}, error() {}, warn: (line: string) => warnings.push(line) },
      config: { getFlag: () => undefined },
    } as never,
  )
  const admitted = async (text: string) => {
    const ctx = { sessionManager: { getSessionId: () => "lead" } }
    for (const handler of handlers.get("external_message_admitted") ?? [])
      await handler({ type: "external_message_admitted", delivery_id: "row-on-lead", text }, ctx)
  }
  return { admitted, warnings }
}

const NOTICE_BODY = "Sub-session notice: thread child sent delivery dlv-1 to chat:C1."
const admittedText = (notice: string | undefined, body: string) =>
  renderDeliveryText({
    delivery_id: "row-on-lead",
    body,
    mode_requested: "follow_up",
    mode_effective: "follow_up",
    envelope: {
      provenance: { workspace: "w", project: "p" },
      origin: { session: "child" },
      actor: "child",
      via: ["child"],
      root_id: "r",
      hop: 1,
      delivery_id: "row-on-lead",
      ...(notice === undefined ? {} : { notice }),
    },
  })

test("#given lead opened by root #when a notice is admitted into lead twice and an ordinary delivery once #then root gets exactly one follow-up notice, sent as lead with the same delivery id and body", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "thread-notice-forward-"))
  const store = createGatewayStore({ agentDir })
  cleanups.push(async () => {
    await store.dispose()
    rmSync(agentDir, { recursive: true, force: true })
  })
  await store.recordThreadCreation({ creator_durable_id: "root", created_durable_id: "lead" })
  const { admitted, warnings } = lead(agentDir, store)
  await admitted(admittedText("dlv-1", NOTICE_BODY))
  await admitted(admittedText("dlv-1", NOTICE_BODY))
  await admitted(admittedText(undefined, "an ordinary message"))
  expect(warnings).toEqual([])
  const db = new Database(gatewayDatabasePath(agentDir), { readonly: true })
  try {
    const rows = db
      .query("SELECT target_durable_id, sender, envelope, mode_requested, body FROM deliveries ORDER BY seq")
      .all() as { target_durable_id: string; sender: string; envelope: string; mode_requested: string; body: string }[]
    expect(
      rows.map((row) => [
        row.target_durable_id,
        row.sender,
        JSON.parse(row.envelope).notice,
        row.mode_requested,
        row.body,
      ]),
    ).toEqual([["root", "session:lead", "dlv-1", "follow_up", NOTICE_BODY]])
  } finally {
    db.close()
  }
})
