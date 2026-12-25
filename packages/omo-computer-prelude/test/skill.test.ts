import { execFileSync, spawnSync } from "node:child_process"
import { appendFileSync, cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { expect, test } from "vitest"

import { disagreements, kernelHelpers } from "../scripts/helper-names.ts"

const packageDir = join(import.meta.dirname, "..")
const text = readFileSync(join(packageDir, "skill/SKILL.md"), "utf8")

test("every shipped copy is its source, which names the helpers of both kernels", () => {
  execFileSync("bun", [join(packageDir, "scripts/generate-skill.ts"), "--check"], { stdio: "inherit" })
})

test("a changed source is stale until it is generated, and a text the kernels disagree with is never written", () => {
  const root = mkdtempSync(join(tmpdir(), "omo-computer-skill-"))
  try {
    for (const part of ["scripts", "src", "skill"])
      cpSync(join(packageDir, part), join(root, "prelude", part), { recursive: true })
    const generate = (...flags: string[]) =>
      spawnSync("bun", [join(root, "prelude/scripts/generate-skill.ts"), ...flags]).status
    const source = join(root, "prelude/skill/SKILL.md")
    const copied = () => readFileSync(join(root, "omo-senpi/skills/computer-use/SKILL.md"), "utf8")
    expect([generate("--check"), generate(), generate("--check")]).toEqual([1, 0, 0])
    appendFileSync(source, "One more line.\n")
    expect([generate("--check"), generate(), generate("--check")]).toEqual([1, 0, 0])
    const written = copied()
    expect(written).toBe(readFileSync(source, "utf8"))
    appendFileSync(source, "`computer.oldHelper()`\n")
    expect(generate()).toBe(1)
    expect(copied()).toBe(written)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("a helper only one kernel has is reported", async () => {
  const { javascript, python } = await kernelHelpers()
  const without = (names: readonly string[], name: string) => names.filter((other) => other !== name)
  expect(disagreements({ javascript, python: { ...python, ax: without(python.ax, "children") } }, text)).toEqual([
    "ax.children is only in the JavaScript kernel",
  ])
  expect(
    disagreements({ javascript: { ...javascript, app: without(javascript.app, "observe") }, python }, text),
  ).toEqual(["app.observe is only in the Python kernel"])
})

test("a helper the text leaves out, and one it names that is gone, are reported", async () => {
  const { javascript, python } = await kernelHelpers()
  const added = {
    javascript: { ...javascript, computer: [...javascript.computer, "newHelper"] },
    python: { ...python, computer: [...python.computer, "new_helper"] },
  }
  expect(disagreements(added, text)).toEqual(["computer.newHelper is not in the text"])
  // Naming an element's helper on a window does not document it.
  expect(disagreements({ javascript, python }, text.replaceAll("computer.ax.drill(", "app.drill("))).toEqual([
    "ax.drill is not in the text",
    "app.drill is in the text but in no kernel",
  ])
  const gone = `${text}\n\`app.setValue(ref)\`\n\`\`\`python\ncomputer.old_helper()\n\`\`\`\n`
  expect(disagreements({ javascript, python }, gone).sort()).toEqual([
    "app.setValue is in the text but in no kernel",
    "computer.old_helper is in the text but in no kernel",
  ])
})
