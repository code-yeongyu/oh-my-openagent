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
}

/** Enough of a receipt for both kernels to build an app from. */
const APP = { value: { id: "app:1" } }

const PYTHON = `
import json, runpy, sys
Computer = runpy.run_path(sys.argv[1])["Computer"]
computer = Computer(lambda request: ${JSON.stringify(APP)}, print)
found = {"computer": computer, "window": computer.window("1"), "app": computer.get_app("App"), "ax": computer.ax}
names = lambda value: [name for name in dir(value) if name[0] != "_" and callable(getattr(value, name))]
print(json.dumps({surface: names(value) for surface, value in found.items()}))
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
  return {
    javascript: {
      computer: functionNames(computer),
      window: functionNames(computer.window("1")),
      app: functionNames(await computer.getApp("App")),
      ax: functionNames(computer.ax),
    },
    python: JSON.parse(execFileSync("python3", ["-B", "-c", PYTHON, source], { encoding: "utf8" })),
  }
}

/** The Python spelling of a JavaScript helper. A class keeps its name. */
function pythonName(name: string): string {
  return /^[A-Z]/.test(name) ? name : name.replaceAll(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`)
}

/** Every helper a Markdown text calls in its code, and every class of `computer` it names there. */
function mentions(text: string): { readonly surface: Surface; readonly name: string }[] {
  const code = [...text.matchAll(/```[\s\S]*?```|`[^`\n]+`/g)].join("\n")
  return [...code.matchAll(/\b(?:computer\.)?(computer|window|app|ax)\.([A-Z]\w*|\w+(?=\())/g)].flatMap(
    ([, receiver, name]) => {
      const surface = SURFACES.find((known) => known === receiver)
      return surface && name ? [{ surface, name }] : []
    },
  )
}

/** What the two kernels and `text` disagree about. A window's helper may be shown on any of the three window owners. */
export function disagreements({ javascript, python }: Kernels, text: string): string[] {
  const named = mentions(text)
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
