import { Database } from "bun:sqlite"
import { gatewayDatabasePath } from "../../thread/gateway/paths"
import { createHash } from "node:crypto"
import { expect, spyOn, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createGatewayStore } from "../../thread/gateway/store"
import type { ThreadHost } from "../../thread/tools/ports"
import { assembleThreadFacade } from "../thread-assembly"

for (const principal of [
  { kind: "script", uid: 501 },
  { kind: "session", session_id: "sender" },
] as const) {
  test(`${principal.kind} sends a structured first prompt once with the creator's mode and turn guard`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "sdk-first-"))
    const socket = join(dir, "host.sock")
    const row = {
      sessionId: "target",
      durableSessionId: "target",
      cwd: dir,
      name: "target",
      socket,
      status: "open",
      endpoint_kind: "rpc_host",
    } as const
    const unused = async (): Promise<never> => {
      throw new Error("unexpected host effect")
    }
    const host: ThreadHost = {
      socket,
      listSessions: async () => [row],
      openSession: unused,
      getMessages: async () => [{ role: "user", content: "fixture message" }],
      getState: async () => ({ isStreaming: true, activeTurnId: "42" }),
      interrupt: unused,
      prompt: unused,
      setModel: unused,
      setSessionName: unused,
      setThinkingLevel: unused,
      getAvailableModels: unused,
      getAvailableThinkingLevels: unused,
      gateway: {
        wake: async (_endpoint, ids) => {
          const self = await store.identity()
          for (const delivery_id of ids) {
            await store.claim({ now: store.now(), delivery_id, self, lane: "steer" })
            await store.recordOutcome({
              now: store.now(),
              delivery_id,
              self,
              outcome: { kind: "admitted", admission_kind: "steered", turn_epoch: 42 },
            })
          }
          return { admitted: ids.map((delivery_id) => ({ delivery_id, kind: "steered" as const })) }
        },
      },
    }
    const store = createGatewayStore({ agentDir: dir })
    const enqueue = spyOn(store, "enqueue")
    const { root } = assembleThreadFacade({
      env: { HOME: dir },
      agentDir: dir,
      cwd: dir,
      uid: 501,
      principal,
      threads: { firstPromptWaitMs: 0 },
      ports: { host, store },
    })
    try {
      const input = {
        thread: "target",
        prompt: {
          message: "check in",
          delivery: "steer",
          expected_turn_id: "42",
          summary: "not-for-the-delivery-store",
        },
        idempotency_key: "input-marker-contents-create",
      } as const
      const answer = await root.threads.create(input)
      expect(answer).toMatchObject({ kind: "ok", thread: "target", prompt: { not_carried: ["summary"] } })
      await root.threads.create(input)
      expect(enqueue.mock.calls.length).toBe(1)
      expect(enqueue.mock.calls[0]?.[0]).toMatchObject({
        target_durable_id: "target",
        expected_turn_id: 42,
        mode: "steer",
        sender_principal: principal.kind === "session" ? "session:sender" : "cli:501",
      })
      expect(enqueue.mock.calls[0]?.[0].body).toContain("check in")
      expect(JSON.stringify(enqueue.mock.calls)).not.toContain("not-for-the-delivery-store")
      expect(JSON.stringify(answer)).not.toContain("not-for-the-delivery-store")
      const read = await root.threads.read({
        thread: "target",
        idempotency_key: "input-marker-contents-read",
        limit: 1,
      })
      expect(read).toMatchObject({ kind: "ok", thread: "target" })
      const sent = await root.threads.send({
        thread: "target",
        message: "one peer message",
        delivery: "steer",
        expected_turn_id: "42",
        summary: "not-for-the-delivery-store",
        idempotency_key: "input-marker-contents-send",
      })
      expect(sent).toMatchObject({ kind: "ok", not_carried: ["summary"] })
      expect(JSON.stringify(enqueue.mock.calls)).not.toContain("not-for-the-delivery-store")
      const db = new Database(gatewayDatabasePath(dir), { readonly: true })
      try {
        const owner = principal.kind === "session" ? "session:sender" : "cli:501"
        for (const [op, tag] of [
          ["thread_create", "create"],
          ["thread_read", "read"],
          ["deliver", "send"],
        ]) {
          const digest = createHash("sha256")
            .update(owner + "\0" + op + "\0input-marker-contents-" + tag)
            .digest()
          expect(
            db
              .query("SELECT status FROM receipts WHERE principal=? AND operation=? AND idempotency_key=?")
              .get(owner, op, digest),
          ).toEqual({ status: "completed" })
        }
        expect(
          db
            .query(
              "SELECT count(*) AS n FROM receipts WHERE instr(cast(idempotency_key as text),?)>0 OR instr(result,?)>0 OR instr(result,?)>0",
            )
            .get("input-marker-contents-", "input-marker-contents-", "not-for-the-delivery-store"),
        ).toEqual({ n: 0 })
      } finally {
        db.close()
      }
    } finally {
      await root.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })
}
