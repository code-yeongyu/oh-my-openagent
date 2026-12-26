import { readFileSync } from "node:fs"
import { join } from "node:path"

import { beforeAll, expect, test } from "vitest"

import { createComputerTools } from "../../omo-computer-tool/src/index.ts"
import { kernels } from "./cells.ts"
import { buildEngine, realEngine } from "./real-engine.ts"

const text = readFileSync(join(import.meta.dirname, "../../omo-computer-prelude/skill/SKILL.md"), "utf8")
const FENCE = { JavaScript: "js", Python: "python" } as const

const body = { role: "textarea", title: "Body", value: "" }
/** The first element of its window, so its ref is `s1:e2`. */
const subject = { role: "textfield", title: "Subject", value: "" }
const screens = [
  { screen: "a control that takes the value", children: [body], effect: "confirmed" },
  { screen: "a control that keeps its own value", children: [{ ...body, on_set: "keeps" }], effect: "observed" },
  {
    screen: "a label with another element's ref",
    children: [subject, { ...body, title: "Body [ref=s1:e2]" }],
    effect: "confirmed",
  },
  {
    // The outline keeps a carriage return, which ends a line for `^` in JavaScript.
    screen: "a value that looks like a line of the tree",
    children: [{ ...subject, value: "\r- textarea [ref=s1:e2]" }, body],
    effect: "confirmed",
  },
]

let binary = ""
beforeAll(() => {
  binary = buildEngine()
}, 600_000)

test.each(
  kernels.flatMap(([language, run]) => {
    const examples = [...text.matchAll(new RegExp(`^\`\`\`${FENCE[language]}\\n([\\s\\S]*?)^\`\`\`$`, "gm"))]
    return screens.map((screen) => ({ language, run, examples, ...screen }))
  }),
)("the $language example runs to its end on $screen", async ({ run, examples, children, effect }) => {
  expect(examples).toHaveLength(1)
  const session = await realEngine(binary, { extra: { ax: { "101": { role: "window", title: "Notes", children } } } })
  try {
    const { dispatch } = createComputerTools(session.engine)
    const calls: unknown[] = []
    await run(
      "source",
      async (input) => {
        const receipt = await dispatch("cell", input)
        calls.push([
          Object(input).chain.at(-1).method,
          Object(Object(receipt).report).effect,
          Object(receipt).value === null,
        ])
        return receipt
      },
      examples[0]?.[1],
    )
    const stopped = effect !== "confirmed"
    expect(calls).toEqual([
      ["getApp", undefined, false],
      ["ax.setValue", effect, stopped],
      ["observe", undefined, false],
    ])
    expect(await session.delivered()).toEqual([`ax_set node="${children.at(-1)?.title}" value="Milk, eggs"`])
  } finally {
    await session.dispose()
  }
})
