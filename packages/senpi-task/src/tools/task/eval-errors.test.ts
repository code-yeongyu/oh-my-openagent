import { expect, test } from "bun:test"
import { createTaskTool } from "./tool"
import { createFakeManager, makeDeps } from "./__fixtures__/task-tool-fakes"
import { engineSession } from "./__fixtures__/engine-session"

test("#given a refused task #when called by an eval cell #then the bridge preserves the refusal", async () => {
  // given
  const tool = createTaskTool(makeDeps(createFakeManager({})))
  // when
  const run = await engineSession(
    tool,
    {},
    `
    try {
      const result = await tool.task({ category: "quick" });
      console.log(JSON.stringify({ returned: true, result }));
    } catch (error) {
      console.log(JSON.stringify({ thrown: true, name: error.name, message: error.message, details: error.details, result: error.result }));
    }
  `,
  )
  // then
  const message = run.messages[0]
  expect(message?.isError).toBe(false)
  const text = message?.content[0]
  if (text?.type !== "text") throw new Error("missing eval output")
  expect(JSON.parse(text.text)).toMatchObject({
    returned: true,
    result: { hasError: true, details: { status: "invalid_arguments" } },
  })
  expect(message?.details).toMatchObject({
    toolCalls: [{ name: "task", ok: false, details: { status: "invalid_arguments" } }],
  })
  expect(run.hooks.find((event) => (event as { toolName: string }).toolName === "task")).toMatchObject({
    isError: true,
  })
  expect(run.calls).toBe(2)
})
