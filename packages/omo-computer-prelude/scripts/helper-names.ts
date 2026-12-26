// The helper names of both eval kernels, read from the objects their code builds, and what a text gets wrong about them.
import { execFileSync } from "node:child_process"
import { join } from "node:path"

import { createComputerPrelude } from "../src/functions.ts"

const SURFACES = ["computer", "window", "app", "ax"] as const
type Surface = (typeof SURFACES)[number]
type Helpers = Readonly<Record<Surface, readonly string[]>>
interface Kernels {
  readonly javascript: Helpers
  readonly python: Helpers
  /** The other members of a surface, such as an app's `observation`. A text may name them, and they are no helpers. */
  readonly fields: Helpers
}

/** Enough of a receipt for both kernels to build an app from. */
const APP = { value: { id: "app:1" } }

const PYTHON = `
import json, runpy, sys
Computer = runpy.run_path(sys.argv[1])["Computer"]
computer = Computer(lambda request: ${JSON.stringify(APP)}, print)
found = {"computer": computer, "window": computer.window("1"), "app": computer.get_app("App"), "ax": computer.ax}
names = lambda value, helper: [
    name for name in dir(value) if name[0] != "_" and callable(getattr(value, name)) == helper
]
print(json.dumps([{surface: names(value, helper) for surface, value in found.items()} for helper in (True, False)]))
`

function functionNames(value: object): string[] {
  return Object.entries(value).flatMap(([name, member]) => (typeof member === "function" ? [name] : []))
}

export async function kernelHelpers(): Promise<Kernels> {
  const computer = createComputerPrelude(
    async () => APP,
    () => {},
  )
  const source = join(import.meta.dirname, "../src/computer.py")
  const [python, fields]: [Helpers, Helpers] = JSON.parse(
    execFileSync("python3", ["-B", "-c", PYTHON, source], { encoding: "utf8" }),
  )
  return {
    javascript: {
      computer: functionNames(computer),
      window: functionNames(computer.window("1")),
      app: functionNames(await computer.getApp("App")),
      ax: functionNames(computer.ax),
    },
    python,
    fields,
  }
}

/** The Python spelling of a JavaScript helper. A class keeps its name. */
function pythonName(name: string): string {
  return /^[A-Z]/.test(name) ? name : name.replaceAll(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`)
}

/**
 * Every member a Markdown text names in its code, called or not, on `computer`, `computer.ax`, `window` and `app`, and on
 * a variable the text assigns from `getApp` or `window`. A field of a field, such as `app.window.placement`, is not one.
 */
function mentions(text: string): { readonly surface: Surface; readonly name: string }[] {
  const code = [...text.matchAll(/```[\s\S]*?```|`[^`\n]+`/g)].join("\n")
  const receivers = new Map<string | undefined, Surface>([
    ...SURFACES.map((surface) => [surface, surface] as const),
    ["computer.ax", "ax"],
  ])
  for (const [, variable, opener] of code.matchAll(
    /(?<![\w.])(\w+)\s*=\s*(?:await\s+)?computer\.(window|getApp|get_app)\(/g,
  )) {
    receivers.set(variable, opener === "window" ? "window" : "app")
  }
  return [...code.matchAll(/(?<![\w.])(computer\.ax|\w+)\.([A-Za-z]\w*)/g)].flatMap(([, receiver, name]) => {
    const surface = receivers.get(receiver)
    return surface && name ? [{ surface, name }] : []
  })
}

/** What the two kernels and `text` disagree about. A window's helper may be shown on any of the three window owners. */
export function disagreements({ javascript, python, fields }: Kernels, text: string): string[] {
  const named = mentions(text).filter(({ surface, name }) => !fields[surface].includes(name))
  const has = (surface: Surface, name: string) => javascript[surface].includes(name) || python[surface].includes(name)
  const problems = SURFACES.flatMap((surface) => [
    ...javascript[surface]
      .filter((name) => !python[surface].includes(pythonName(name)))
      .map((name) => `${surface}.${name} is only in the JavaScript kernel`),
    ...python[surface]
      .filter((name) => !javascript[surface].some((other) => other === name || pythonName(other) === name))
      .map((name) => `${surface}.${name} is only in the Python kernel`),
    ...javascript[surface]
      .filter((name) => !named.some((one) => one.name === name && (one.surface === "ax") === (surface === "ax")))
      .map((name) => `${surface}.${name} is not in the text`),
  ])
  const gone = named
    .filter(({ surface, name }) => !has(surface, name))
    .map(({ surface, name }) => `${surface}.${name} is in the text but in no kernel`)
  return [...new Set([...problems, ...gone])]
}
