import { readFileSync } from "node:fs"
import { join } from "node:path"

import { beforeAll, expect, test } from "vitest"

import { createComputerTools } from "../../omo-computer-tool/src/index.ts"
import { kernels } from "./cells.ts"
import { buildEngine, realEngine } from "./real-engine.ts"

const text = readFileSync(join(import.meta.dirname, "../../omo-computer-prelude/skill/SKILL.md"), "utf8")
const FENCE = { JavaScript: "js", Python: "python" } as const

let binary = ""
beforeAll(() => {
  binary = buildEngine()
}, 600_000)

test.each(
  kernels.flatMap(([language, run]) => {
    const examples = [...text.matchAll(new RegExp(`^\`\`\`${FENCE[language]}\\n([\\s\\S]*?)^\`\`\`$`, "gm"))]
    return [
      { language, run, examples, control: "takes the value", field: {}, effect: "confirmed" },
      { language, run, examples, control: "keeps its own", field: { on_set: "keeps" }, effect: "observed" },
    ]
  }),
)("the $language example runs to its end when the control $control", async ({ run, examples, field, effect }) => {
  expect(examples).toHaveLength(1)
  const subject = await realEngine(binary, {
    extra: {
      ax: {
        "101": { role: "window", title: "Notes", children: [{ role: "textarea", title: "Body", value: "", ...field }] },
      },
    },
  })
  try {
    const { dispatch } = createComputerTools(subject.engine)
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
    expect(await subject.delivered()).toEqual(['ax_set node="Body" value="Milk, eggs"'])
  } finally {
    await subject.dispose()
  }
})
