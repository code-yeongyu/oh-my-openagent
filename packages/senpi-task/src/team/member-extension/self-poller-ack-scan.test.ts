import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { TeamModeConfigSchema, type TeamModeConfig } from "@oh-my-opencode/team-core/config"
import { sendMessage } from "@oh-my-opencode/team-core/team-mailbox"
import type { Message } from "@oh-my-opencode/team-core/types"

import type { PersistedTaskEvent } from "../../store"
import { buildPeerMessageEnvelope } from "../messaging/message"
import { createMemberSelfPoller } from "./self-poller"

const TEAM_RUN_ID = "11111111-1111-4111-8111-111111111111"
const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

type Harness = {
  readonly config: TeamModeConfig
  readonly inboxDir: string
  readonly sessionDir: string
  readonly sessionPath: string
  readonly injected: string[]
  readonly events: PersistedTaskEvent[]
}

function createHarness(): Harness {
  const root = mkdtempSync(join(tmpdir(), "senpi-member-ack-scan-"))
  roots.push(root)
  const baseDir = join(root, "teams")
  const sessionDir = join(root, "sessions")
  mkdirSync(sessionDir, { recursive: true })
  return {
    config: TeamModeConfigSchema.parse({ base_dir: baseDir }),
    inboxDir: join(baseDir, "runtime", TEAM_RUN_ID, "inboxes", "alice"),
    sessionDir,
    sessionPath: join(sessionDir, "20260712_session.jsonl"),
    injected: [],
    events: [],
  }
}

function message(messageId: string): Message {
  return { version: 1, messageId, from: "lead", to: "alice", kind: "message", body: "hello", timestamp: 1 }
}

function ordinaryLine(index: number): string {
  return `${JSON.stringify({
    type: "message",
    message: { role: "assistant", content: [{ type: "text", text: `ordinary record ${index} `.repeat(40) }] },
  })}\n`
}

function escapedEnvelopeLine(value: Message): string {
  const record = JSON.stringify({
    type: "message",
    message: { role: "user", content: [{ type: "text", text: buildPeerMessageEnvelope(value) }] },
  })
  const escaped = record
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("messageId=", "messageI\\u0064=")
  return `${escaped}\n`
}

function processedIds(harness: Harness): string[] {
  const processedDir = join(harness.inboxDir, "processed")
  if (!existsSync(processedDir)) return []
  return readdirSync(processedDir)
    .filter((name) => name.endsWith(".json"))
    .map((name) => name.slice(0, -".json".length))
    .sort()
}

function deliveredPayload(messageId: string): unknown {
  return { message_id: messageId, from: "lead", to: "alice", kind: "message" }
}

function injectedMessageIds(harness: Harness): string[] {
  return harness.injected
    .map((envelope) => envelope.match(/messageId="([^"]+)"/)?.[1])
    .filter((messageId): messageId is string => messageId !== undefined)
}

describe("member self-poller pending ack scanning", () => {
  test("#given four pending deliveries and ordinary history #when ack checks repeat #then history is not decoded and late escaped envelopes commit in order", async () => {
    const harness = createHarness()
    const values = [
      message("66666666-6666-4666-8666-666666666661"),
      message("66666666-6666-4666-8666-666666666662"),
      message("66666666-6666-4666-8666-666666666663"),
      message("66666666-6666-4666-8666-666666666664"),
    ]
    for (const value of values) {
      await sendMessage(value, TEAM_RUN_ID, harness.config, { isLead: true, activeMembers: ["alice"] })
    }
    const selfPoller = createMemberSelfPoller({
      teamRunId: TEAM_RUN_ID,
      memberName: "alice",
      config: harness.config,
      sessionDir: harness.sessionDir,
      inject: (content) => harness.injected.push(content),
      appendEvent: (event) => harness.events.push(event),
    })
    await selfPoller.pollOnce()
    expect(harness.injected).toHaveLength(4)
    expect(harness.events).toHaveLength(0)

    let content = ""
    for (let index = 0; index < 20; index += 1) content += ordinaryLine(index)
    writeFileSync(harness.sessionPath, content, "utf8")

    const parseSpy = spyOn(JSON, "parse")
    const fixtureDecodes = (): number =>
      parseSpy.mock.calls.filter(([line]) => typeof line === "string" && line.includes('"type":"message"')).length
    try {
      await selfPoller.checkPendingAcks()
      expect(fixtureDecodes()).toBe(0)
      expect(processedIds(harness)).toEqual([])
      expect(harness.events).toHaveLength(0)

      appendFileSync(harness.sessionPath, escapedEnvelopeLine(values[2]), "utf8")
      await selfPoller.checkPendingAcks()
      expect(processedIds(harness)).toEqual([values[2].messageId])
      expect(harness.events).toEqual([
        { type: "team_message_delivered", payload: deliveredPayload(values[2].messageId) },
      ])
      expect(fixtureDecodes()).toBe(1)

      appendFileSync(
        harness.sessionPath,
        `${escapedEnvelopeLine(values[1])}${escapedEnvelopeLine(values[3])}${escapedEnvelopeLine(values[0])}`,
        "utf8",
      )
      await selfPoller.checkPendingAcks()
      expect(processedIds(harness)).toEqual(values.map((value) => value.messageId).sort())
      const pendingOrder = injectedMessageIds(harness).filter((messageId) => messageId !== values[2].messageId)
      expect(pendingOrder).toHaveLength(3)
      expect(harness.events).toEqual([
        { type: "team_message_delivered", payload: deliveredPayload(values[2].messageId) },
        ...pendingOrder.map((messageId) => ({
          type: "team_message_delivered",
          payload: deliveredPayload(messageId),
        })),
      ])
      expect(fixtureDecodes()).toBe(4)
      expect(harness.injected).toHaveLength(4)
      expect(readdirSync(harness.inboxDir).filter((name) => name.startsWith(".delivering-"))).toEqual([])
    } finally {
      parseSpy.mockRestore()
    }
  })
})
