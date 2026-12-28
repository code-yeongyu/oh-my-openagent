import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createTaskRecord } from "../state"
import * as records from "./record-store"
import { migrateHostSessionSockets } from "./rollback-migrate"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function race(socket: string, dead: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "rollback-concurrent-"))
  roots.push(dir)
  const create = records.createTaskRecordStore
  const writer = create({ project_dir: dir, task: { state_dir: dir } })
  const task = createTaskRecord({
    parent_session_id: "parent",
    root_session_id: "root",
    depth: 0,
    execution_mode: "process",
    model: "test/model",
    notify_on_terminal: false,
  })
  const host = { socket: "planned.sock", routing_id: "r", session_path: join(dir, "s.jsonl"), instance_id: "i" }
  writer.save({ ...task, runner_kind: "host-session", host_session: host })
  const migrate = () => {
    const factory = spyOn(records, "createTaskRecordStore").mockImplementation((config) => {
      const store = create(config)
      return {
        ...store,
        mutate(id, update) {
          writer.replace({ ...task, runner_kind: "host-session", host_session: { ...host, socket } })
          return store.mutate(id, update)
        },
      }
    })
    try {
      return migrateHostSessionSockets(dir, { to: "target.sock", deadEndpoints: new Set(dead) })
    } finally {
      factory.mockRestore()
    }
  }
  return {
    migrate,
    current: () => writer.load(task.task_id)?.host_session?.socket,
    log: join(dir, "logs", `${task.task_id}.jsonl`),
  }
}

describe("#given another writer replaces the planned socket just before the record lock", () => {
  test("#when the new socket is unverified #then refuse without changing it or logging a move", () => {
    const { migrate, current, log } = race("unknown.sock", ["planned.sock"])
    expect(migrate).toThrow("live or unverified endpoint unknown.sock")
    expect(current()).toBe("unknown.sock")
    expect(existsSync(log)).toBe(false)
  })

  test("#when already at the target #then do not count or log a move", () => {
    const { migrate, current, log } = race("target.sock", ["planned.sock"])
    expect(migrate().migrated).toBe(0)
    expect(current()).toBe("target.sock")
    expect(existsSync(log)).toBe(false)
  })

  test("#when both sockets are verified #then log the socket actually replaced", () => {
    const { migrate, current, log } = race("second.sock", ["planned.sock", "second.sock"])
    expect(migrate().migrated).toBe(1)
    expect(current()).toBe("target.sock")
    expect(JSON.parse(readFileSync(log, "utf8"))).toMatchObject({
      type: "host_session_migrated",
      payload: { from: "second.sock", to: "target.sock", reason: "rollback" },
    })
  })
})
