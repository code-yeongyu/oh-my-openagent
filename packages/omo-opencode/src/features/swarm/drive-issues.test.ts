/// <reference path="../../../../bun-test.d.ts" />
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { SwarmDrive, DriveCasConflictError } from "./drive"
import { IssueBoard } from "./issue-board"
import { SwarmStore } from "./store"
import { assertUsableProjectRoot } from "./paths"
import { homedir } from "node:os"

let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "swarm-test-"))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe("swarm drive CAS", () => {
  test("#given a drive path at version 1 /#when CAS write against stale version /#then conflict naming the actual version", () => {
    const drive = new SwarmDrive(join(root, "drive"))
    drive.write({ path: "briefs/a.md", content: "v1", author: "crew-1", writeId: "w1" })
    expect(() =>
      drive.write({ path: "briefs/a.md", content: "v2", author: "crew-2", writeId: "w2", expectedVersion: 0 }),
    ).toThrow(DriveCasConflictError)
    expect(drive.read("briefs/a.md").content).toBe("v1")
  })

  test("#given a write /#when replayed with the same writeId /#then same version, no new history row", () => {
    const drive = new SwarmDrive(join(root, "drive"))
    const first = drive.write({ path: "x.md", content: "one", author: "a", writeId: "w1" })
    const replay = drive.write({ path: "x.md", content: "one", author: "a", writeId: "w1" })
    expect(replay).toEqual({ version: first.version, blobHash: first.blobHash, replayed: true })
    expect(drive.history("x.md")).toHaveLength(1)
  })

  test("#given two writers on different paths /#when both write /#then both land (per-path commits, no shared head)", () => {
    const drive = new SwarmDrive(join(root, "drive"))
    drive.write({ path: "a.md", content: "a", author: "w1", writeId: "wa" })
    drive.write({ path: "b.md", content: "b", author: "w2", writeId: "wb" })
    expect(drive.read("a.md").content).toBe("a")
    expect(drive.read("b.md").content).toBe("b")
    drive.write({ path: "a.md", content: "a2", author: "w1", writeId: "wa2", expectedVersion: 1 })
    expect(drive.history("a.md").map((v) => v.version)).toEqual([1, 2])
  })
})

describe("issue board atomic claims", () => {
  test("#given an open issue /#when two owners claim /#then first wins, second refusal names the owner", () => {
    const board = new IssueBoard(join(root, "board"))
    board.create("ISSUE-1", "fix auth")
    const first = board.claim("ISSUE-1", "crew-a")
    const second = board.claim("ISSUE-1", "crew-b")
    expect(first.claimed).toBe(true)
    expect(second.claimed).toBe(false)
    if (!second.claimed) expect(second.owner).toBe("crew-a")
  })

  test("#given a claimed issue /#when non-owner releases /#then refused; owner release allows re-claim", () => {
    const board = new IssueBoard(join(root, "board"))
    board.create("I2", "t")
    board.claim("I2", "crew-a")
    expect(() => board.release("I2", "crew-b")).toThrow("owned by crew-a")
    board.release("I2", "crew-a")
    expect(board.claim("I2", "crew-b").claimed).toBe(true)
  })

  test("#given an open issue /#when jumping to done /#then invalid transition refused", () => {
    const board = new IssueBoard(join(root, "board"))
    board.create("I3", "t")
    expect(() => board.updateStatus("I3", "done")).toThrow("invalid issue transition")
  })
})

describe("durable swarm store", () => {
  test("#given saved state /#when a fresh store loads the same dir /#then identical rows (restart-safe re-plan)", () => {
    const store = new SwarmStore({ projectRoot: root, id: "sw1" })
    store.create({
      goal: "audit repos",
      verificationBar: "repro+control",
      limits: { spendCapUsd: 500, crewMemoryGb: 64, allowedModels: [] },
      status: "active",
    })
    store.addAsk({ kind: "approval", title: "Approve", body: null, proposedLimits: null })
    const reloaded = new SwarmStore({ projectRoot: root, id: "sw1" })
    expect(reloaded.load()).toEqual(store.load())
    expect(existsSync(join(root, ".omo", "swarm", "sw1", "state.json"))).toBe(true)
  })

  test("#given project root is $HOME /#when creating swarm state /#then refused (OmO home guard)", () => {
    expect(() => assertUsableProjectRoot(homedir())).toThrow("$HOME")
  })
})
