import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import type { Message } from "@oh-my-opencode/team-core/types"

import { buildPeerMessageEnvelope } from "../messaging/message"
import { sessionJsonlContainsMessage } from "./session-scan"

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function tempDir(): string {
  const root = mkdtempSync(join(tmpdir(), "senpi-member-session-scan-"))
  roots.push(root)
  return root
}

function message(messageId: string): Message {
  return { version: 1, messageId, from: "lead", to: "alice", kind: "message", body: "hello", timestamp: 1 }
}

function envelopeRecord(messageId: string): string {
  return JSON.stringify({
    type: "message",
    message: { role: "user", content: [{ type: "text", text: buildPeerMessageEnvelope(message(messageId)) }] },
  })
}

function envelopeLine(messageId: string): string {
  return `${envelopeRecord(messageId)}\n`
}

function escapedEnvelopeLine(messageId: string): string {
  const escaped = envelopeRecord(messageId)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("peer_message", "peer\\u005fmessage")
    .replaceAll("messageId=", "messageI\\u0064=")
  return `${escaped}\n`
}

function ordinaryLine(index: number): string {
  return `${JSON.stringify({
    type: "message",
    message: { role: "assistant", content: [{ type: "text", text: `ordinary record ${index} `.repeat(40) }] },
  })}\n`
}

describe("sessionJsonlContainsMessage", () => {
  test("#given a hidden custom message with a peer envelope #when scanned #then it finds the messageId", async () => {
    const root = tempDir()
    const messageId = "message-hidden-1"
    const content = `<peer_message from="lead" to="worker" messageId="${messageId}">hello</peer_message>`
    writeFileSync(
      join(root, "session.jsonl"),
      `${JSON.stringify({
        type: "custom_message",
        customType: "senpi-task:team-message",
        display: false,
        content,
      })}\n`,
      "utf8",
    )

    expect(await sessionJsonlContainsMessage(root, messageId)).toBe(true)
  })

  test("#given ordinary records without an envelope marker #when a message is checked #then no JSON record is decoded", async () => {
    const root = tempDir()
    const content = Array.from({ length: 25 }, (_, index) => ordinaryLine(index)).join("")
    writeFileSync(join(root, "session.jsonl"), content, "utf8")
    const parseSpy = spyOn(JSON, "parse")
    try {
      expect(await sessionJsonlContainsMessage(root, "absent-message")).toBe(false)
      const decodedFixtureLines = parseSpy.mock.calls.filter(
        ([line]) => typeof line === "string" && line.includes('"type":"message"'),
      )
      expect(decodedFixtureLines).toHaveLength(0)
    } finally {
      parseSpy.mockRestore()
    }
  })

  test("#given an envelope record without its terminating newline #when checked #then it is withheld until the newline lands", async () => {
    const root = tempDir()
    const path = join(root, "session.jsonl")
    const messageId = "message-partial-1"
    writeFileSync(path, `${ordinaryLine(0)}${envelopeRecord(messageId)}`, "utf8")
    expect(await sessionJsonlContainsMessage(root, messageId)).toBe(false)
    appendFileSync(path, "\n", "utf8")
    expect(await sessionJsonlContainsMessage(root, messageId)).toBe(true)
  })

  test("#given a unicode-escaped envelope #when scanned #then the escaped marker and attribute still match", async () => {
    const root = tempDir()
    writeFileSync(join(root, "session.jsonl"), `${ordinaryLine(0)}${escapedEnvelopeLine("message-escaped-1")}`, "utf8")
    expect(await sessionJsonlContainsMessage(root, "message-escaped-1")).toBe(true)
    expect(await sessionJsonlContainsMessage(root, "message-escaped-2")).toBe(false)
  })

  test("#given key-only, split and malformed decoys #when scanned #then only a complete envelope value matches", async () => {
    const root = tempDir()
    const path = join(root, "session.jsonl")
    const messageId = "message-decoy-1"
    const decoys = [
      `${JSON.stringify({ '<peer_message messageId="x"': "ordinary" })}\n`,
      `${JSON.stringify({ type: "message", text: "<peer_message " })}\n`,
      `${JSON.stringify({ type: "message", text: `messageId="${messageId}"` })}\n`,
      `${JSON.stringify({ type: "message", parts: ["<peer_message ", `messageId="${messageId}"`] })}\n`,
      `{"type":"message","content":"<peer_message messageId=\"${messageId}\""\n`,
    ].join("")
    writeFileSync(path, decoys, "utf8")
    expect(await sessionJsonlContainsMessage(root, messageId)).toBe(false)
    appendFileSync(path, envelopeLine(messageId), "utf8")
    expect(await sessionJsonlContainsMessage(root, messageId)).toBe(true)
  })
})
