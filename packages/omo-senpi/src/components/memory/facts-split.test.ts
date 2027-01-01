import { expect, test } from "bun:test"
import { GitMemoryRepo, projectTranscriptEntries, readLedger } from "@oh-my-opencode/memory-core"
import type { ChildSpec } from "@oh-my-opencode/senpi-task"
import type { FactsAgreementTool } from "./facts-agreement-tool"
import type { FactsRecordTool } from "./facts-record-tool"
import { FactsExtractorRunner, fixture, runnerOptions } from "./facts-runner.test-support"

const quote = "Always use tabs in scripts."
const date = "2026-08-10"
const sent_at = date + "T12:00:00Z"
const source = { sessionId: "s", messageId: "one" }

async function split(fail: string, answer: string, about?: string) {
  const { root, identity, queue } = await fixture()
  await queue.enqueue({
    identity: identity.id,
    sessionId: "s",
    conversationId: "s",
    entries: projectTranscriptEntries(
      { kind: "user", origin: "person", text: quote, sent_at, messageId: "one" },
      sent_at,
    ),
  })
  const starts: ChildSpec[] = []
  const base = runnerOptions(root, identity, queue, "empty")
  const runner = new FactsExtractorRunner({
    ...base,
    createRunner: () => ({
      async start(spec) {
        starts.push(spec)
        const tool = spec.memberScopedTools?.[0]
        if (tool?.name === "record_fact") {
          await (tool as FactsRecordTool).execute("fact", { date, text: "The project uses Bun.", scope: "project" })
        } else if (tool?.name === "record_agreement") {
          await (tool as FactsAgreementTool).execute("rule", {
            action: "new",
            text: "Use tabs",
            about,
            applies: "project",
            date,
            quote,
            source,
          })
        }
        if ((tool?.name ?? "check") === fail) throw Error("request failed")
        const handle = await base.createRunner?.({}).start(spec)
        if (!handle) throw Error("missing fixture")
        return { ...handle, waitForIdle: async () => ({ status: "completed" as const, finalResponse: answer }) }
      },
    }),
  })
  const result = await runner.launchPending()
  const repo = new GitMemoryRepo({ dir: identity.paths.repo, agentId: identity.id })
  const files = await repo.lsTree("HEAD")
  return {
    result,
    starts,
    ledger: await readLedger(repo),
    facts: files.filter((p) => p.startsWith("notes/facts/")),
    pending: await queue.listPending(),
  }
}

test.each(["record_fact", "record_agreement", "check", "none"])(
  "#given two requests #when %s fails #then the other work survives and only a checked rule is kept",
  async (fail) => {
    // given
    const yes = JSON.stringify({ holds_again: "yes", words: "Always" })
    // when
    const { starts, ledger, facts, pending, result } = await split(fail, yes, "scripts")
    // then
    expect(starts.map((s) => s.toolAllowlist)).toEqual(
      fail === "record_agreement"
        ? [["record_fact"], ["record_agreement"]]
        : [["record_fact"], ["record_agreement"], []],
    )
    expect(starts[1]?.thinkingLevel).toBe("medium")
    if (starts[2]) expect(starts[2].thinkingLevel).toBe("low")
    expect(result.status).toBe("committed")
    expect(facts).toHaveLength(fail === "record_fact" ? 0 : 1)
    expect(ledger.rows).toHaveLength(fail === "none" || fail === "record_fact" ? 1 : 0)
    expect(pending).toHaveLength(0)
  },
)

test.each(["", "no", "unsure", "yes"])(
  "#given a proposed rule #when the check answers %p without evidence #then nothing about it is written",
  async (answer) => {
    // given
    const response = answer && JSON.stringify({ holds_again: answer, words: answer === "yes" ? "not said" : quote })
    // when
    const { ledger, starts } = await split("none", response, "scripts")
    // then
    expect(starts).toHaveLength(3)
    expect(ledger.ops).toEqual([])
  },
)

test("#given no subject #when the person must decide #then no model is asked again", async () => {
  // given, when
  const { ledger, starts } = await split("none", "")
  // then
  expect(starts).toHaveLength(2)
  expect(ledger.ops).toMatchObject([{ op: "refuse", why: "no_target" }])
})
