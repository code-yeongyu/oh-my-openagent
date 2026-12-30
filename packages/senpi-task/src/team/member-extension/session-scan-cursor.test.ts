import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { appendFileSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import type { Message } from "@oh-my-opencode/team-core/types"

import { buildPeerMessageEnvelope } from "../messaging/message"
import { createSessionJsonlScanner } from "./session-scan"

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function tempDir(): string {
  const root = mkdtempSync(join(tmpdir(), "senpi-member-session-cursor-"))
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

function ordinaryLine(index: number): string {
  return `${JSON.stringify({
    type: "message",
    message: { role: "assistant", content: [{ type: "text", text: `ordinary record ${index} `.repeat(40) }] },
  })}\n`
}

function ordinaryLineOfSize(byteLength: number): string {
  const empty = `${JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "" }] } })}\n`
  const text = "x".repeat(Math.max(0, byteLength - empty.length))
  return `${JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text }] } })}\n`
}

describe("createSessionJsonlScanner", () => {
  test("#given four pending ids in one session #when batch scanned #then candidate lines decode once and unchanged history is not reread", async () => {
    const root = tempDir()
    const path = join(root, "session.jsonl")
    const ids = ["batch-1", "batch-2", "batch-3", "batch-4"]
    const initial = `${ordinaryLine(0)}${ordinaryLine(1)}${ids.map(envelopeLine).join("")}${ordinaryLine(2)}`
    writeFileSync(path, initial, "utf8")
    const scanner = createSessionJsonlScanner(root)
    const parseSpy = spyOn(JSON, "parse")
    const fixtureDecodes = (): number =>
      parseSpy.mock.calls.filter(([line]) => typeof line === "string" && line.includes('"type":"message"')).length
    try {
      expect([...(await scanner.findPresent(ids))].sort()).toEqual([...ids].sort())
      expect(fixtureDecodes()).toBe(ids.length)

      appendFileSync(path, ordinaryLine(3), "utf8")
      expect([...(await scanner.findPresent(ids))].sort()).toEqual([...ids].sort())
      expect(fixtureDecodes()).toBe(ids.length)

      appendFileSync(path, envelopeLine("batch-5"), "utf8")
      const found = await scanner.findPresent([...ids, "batch-5"])
      expect(found.has("batch-5")).toBe(true)
      expect(fixtureDecodes()).toBe(ids.length + 1)
    } finally {
      parseSpy.mockRestore()
    }
  })

  test("#given an incomplete trailing envelope line #when the scanner advances #then the tail is withheld until a newline completes it", async () => {
    const root = tempDir()
    const path = join(root, "session.jsonl")
    const messageId = "scanner-partial-1"
    writeFileSync(path, `${ordinaryLine(0)}${envelopeRecord(messageId)}`, "utf8")
    const scanner = createSessionJsonlScanner(root)
    expect(await scanner.contains(messageId)).toBe(false)
    appendFileSync(path, "\n", "utf8")
    expect(await scanner.contains(messageId)).toBe(true)
  })

  test("#given a rotated or truncated session file #when rescanned #then the cursor resets and stale matches are dropped", async () => {
    const root = tempDir()
    const path = join(root, "session.jsonl")
    const messageId = "scanner-rotate-1"
    const original = envelopeLine(messageId)
    writeFileSync(path, original, "utf8")
    const scanner = createSessionJsonlScanner(root)
    expect(await scanner.contains(messageId)).toBe(true)

    const replacementPath = join(root, "replacement.jsonl")
    const replacement = ordinaryLineOfSize(Buffer.byteLength(original, "utf8"))
    writeFileSync(replacementPath, replacement, "utf8")
    expect(Buffer.byteLength(replacement, "utf8")).toBe(Buffer.byteLength(original, "utf8"))
    renameSync(replacementPath, path)
    expect(await scanner.contains(messageId)).toBe(false)

    appendFileSync(path, envelopeLine(messageId), "utf8")
    expect(await scanner.contains(messageId)).toBe(true)

    writeFileSync(path, ordinaryLineOfSize(100), "utf8")
    expect(await scanner.contains(messageId)).toBe(false)
  })
})
