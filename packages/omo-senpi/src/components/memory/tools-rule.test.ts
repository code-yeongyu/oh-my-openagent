import { expect, test } from "bun:test"
import { createMemoryTools } from "./tools"
import { boundFixture } from "./tools.test-support"

test("a stale rule call cannot save a standing instruction from the active conversation", async () => {
  // given
  const { context, repo } = await boundFixture()
  const [tool] = createMemoryTools(() => context)
  const head = await repo.head()
  const entry = {
    type: "message",
    id: "m1",
    inputAttribution: "user",
    inputUnchanged: true,
    message: {
      role: "user",
      timestamp: Date.UTC(2026, 0, 5),
      content: "Please remember this. Keep the draft private.",
    },
  }
  const ctx = { sessionManager: { getSessionId: () => "active", getBranch: () => [entry] } }
  // when
  const stale = JSON.parse(
    '{"command":"rule","text":"Keep drafts private","quote":"Keep the draft private","about":"drafts"}',
  )
  const result = await tool.execute("save", stale, undefined, undefined, ctx)
  // then
  expect(await repo.head()).toBe(head)
  expect(result.isError).toBe(true)
  expect(tool.parameters.properties.command.anyOf.map((item) => item.const)).not.toContain("rule")
})
