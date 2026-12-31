import { describe, expect, spyOn, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { AGREEMENTS_PATH, agreementId } from "@oh-my-opencode/memory-core"

import * as durability from "../../../../memory-core/src/journal/fsync"
import { memorySettings } from "./memory.test-support"
import { fixture } from "./prompt.test-support"
import { createMemoryNoticeInputs } from "./wiring-notice-inputs"

const TEXT = "Never filter the message monitor output"
const ID = agreementId(TEXT)

describe("memory notice inputs warn sink", () => {
  test("#given a directory-sync EIO after the watermark rename #when each notice is resolved #then the warning reaches onWarn", async () => {
    // given
    const { repo, context } = await fixture()
    await mkdir(join(repo.dir, "system"), { recursive: true })
    await writeFile(
      join(repo.dir, AGREEMENTS_PATH),
      `---\ndescription: Agreements\n---\n\n- [global] ${TEXT} <!-- id: ${ID}; by: agent; n: 3; status: needs-human -->\n`,
    )
    await repo.commitWrite([AGREEMENTS_PATH], "chore(facts): extract 1 fact", {
      agentId: "prompt-agent",
      authorName: "Facts Extractor",
    })
    const warnings: string[] = []
    const entries: unknown[] = []
    const inputs = createMemoryNoticeInputs({
      resolveContext: () => context,
      loadSettings: () => memorySettings(),
      appendEntry: (_, data) => entries.push(data),
      onWarn: (message) => {
        warnings.push(message)
      },
    })
    const sync = durability.syncJournalDirectory
    const intercepted = spyOn(durability, "syncJournalDirectory").mockImplementation(async (dir) => {
      if (dir !== context.identityPaths.notices) return sync(dir)
      throw Object.assign(new Error("injected directory sync failure"), { code: "EIO" })
    })
    try {
      // when
      await inputs.resolveSoulNotice(repo, "session-1", context.identity)
      const flagged = await inputs.resolveAgreementsNotice(repo, "session-1", context.identity)
      // then
      expect(flagged?.map((item) => item.id)).toEqual([ID])
      expect(entries).toHaveLength(1)
      expect(warnings).toHaveLength(2)
      expect(warnings.some((message) => message.includes("soul watermark"))).toBe(true)
      expect(warnings.some((message) => message.includes("agreements watermark"))).toBe(true)
    } finally {
      intercepted.mockRestore()
    }
  }, 30_000)
})

test.each([false, true])(
  "a second retirement between prompts is delivered once after append interruption=%s",
  async (interrupt) => {
    // given
    const { repo, context } = await fixture()
    await mkdir(join(repo.dir, "system"), { recursive: true })
    const commit = async (day: number, status: string) => {
      const row = `- [project] Check artifacts <!-- id: ${ID}; by: agent; n: 0; status: ${status}; at: 2026-01-0${day}T00:00:00Z -->`
      await writeFile(join(repo.dir, AGREEMENTS_PATH), "---\ndescription: Rules\n---\n\n" + row + "\n")
      await repo.commitWrite([AGREEMENTS_PATH], "ledger", { agentId: "fixture", authorName: "Fixture" })
    }
    const delivered: unknown[] = []
    const turn = (fail = false) =>
      createMemoryNoticeInputs({
        resolveContext: () => context,
        loadSettings: () => memorySettings(),
        appendEntry: (_, data) => {
          if (fail) throw new Error("interrupted append")
          delivered.push(data)
        },
      }).resolveAgreementsNotice(repo, "session-1", context.identity)
    await commit(1, "retired; cap: evicted")
    if (interrupt) await expect(turn(true)).rejects.toThrow("interrupted append")
    await turn()
    expect(delivered).toHaveLength(1)
    // when
    await commit(2, "active")
    await commit(3, "retired; cap: evicted")
    await Promise.all([turn(), turn()])
    await turn()
    // then
    expect(delivered).toEqual([1, 2].map(() => expect.objectContaining({ id: ID, cap: "evicted" })))
    await commit(4, "retired; cap: evicted")
    const unavailable = createMemoryNoticeInputs({
      resolveContext: () => context,
      loadSettings: () => memorySettings(),
    })
    expect(await unavailable.resolveAgreementsNotice(repo, "session-1", context.identity)).toBeUndefined()
    await turn()
    expect(delivered).toHaveLength(3)
  },
)
