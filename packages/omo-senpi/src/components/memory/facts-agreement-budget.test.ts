import { expect, test } from "bun:test"
import {
  decideCommand,
  encode,
  GitMemoryRepo,
  line,
  selectCappedFactsBatch,
  type Op,
} from "@oh-my-opencode/memory-core"
import { readFactsAgreementsPayload } from "./facts-agreements"
import { fixture, enqueue } from "./facts-runner.test-support"

test("a hundred long rules leave room for unrelated conversations, with flagged, human and recent rules first", async () => {
  // given
  const { identity, queue } = await fixture()
  await enqueue(queue, identity, "session-2", "m2", "Check another fact")
  const repo = new GitMemoryRepo({ dir: identity.paths.repo, agentId: identity.id })
  const ops: Op[] = []
  for (let i = 0; i < 100; i++) {
    const text = encode({
      text: "文".repeat(190) + String(i).padStart(3, "0"),
      about: "物".repeat(100),
      except: Array(3).fill("例".repeat(70)),
      until: "2099-01-01",
    })
    ops.push(...decideCommand(ops, { op: "add", scope: "global", text }, i * 86400000).ops)
  }
  const flagged = { op: "seen", id: "1111111111", by: "agent", text: "Flagged", t: 0, n: 3, scope: "global" } as const
  ops.push(flagged, { ...flagged, id: "2222222222", text: "Recent agent", n: 0, t: 200 * 86400000 })
  await repo.init({ seedFiles: [{ relativePath: "agreements.ops", content: ops.map(line).join("\n") + "\n" }] })
  const entries = await queue.listPending()
  // when
  const { payload } = await readFactsAgreementsPayload(repo, {
    enabled: true,
    policy: { needsHumanThreshold: 3, maxItems: 128 },
  })
  const envelope = {
    version: 1,
    identity: identity.id,
    today: "2026-08-10",
    knownPeople: [],
    primaryHuman: { slug: "human", aliases: [] },
    ...payload,
  } as const
  const batch = selectCappedFactsBatch({ entries, envelope, now: new Date() })
  // then
  expect(entries).toHaveLength(2)
  expect(batch.selected).toHaveLength(2)
  expect(Buffer.byteLength(JSON.stringify(payload, null, 2))).toBeLessThanOrEqual(48 * 1024)
  const rows = payload.agreements ?? []
  expect(rows[0]?.text).toBe("Flagged")
  expect(rows[1]?.text).toContain("099")
  expect(rows.slice(1).every((row) => row.by === "human")).toBe(true)
  expect(payload).toMatchObject({ agreements_omitted: 102 - rows.length })
})
