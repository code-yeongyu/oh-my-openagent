import { readFileSync } from "node:fs"
import { join } from "node:path"

// What ends two owed legs without any refusal changing, read from the sources of the commit under test.

// `lease-cursor`: whether anything that ships sends the macOS overlay a cursor mark. A mark leaves the backend only as `Update::Draw`,
// which only `Renderer::draw` builds, so whoever wires cursor reports to the overlay has to call the one or build the
// other. The leg is owed for exactly as long as nobody does.

const SHIPPED = ["omo-computer-backend-macos", "omo-computer-engine", "omo-computer-session"]
const IS_TEST_FILE = /(?:^|\/)tests(?:\/|\.rs$)|_tests?\.rs$/
const INLINE_TESTS = /^#\[cfg\(test\)\]\nmod \w+ \{/m
const CALL = /(?:\.|::)draw\b(?!_)/
const BUILT = /\bUpdate::Draw\s*\{(?!\s*\.\.)/

/** Every shipped line that sends a mark, as `<path>:<line>`, apart from the renderer's own method. */
export function markSenders(crates: string): string[] {
  const calls: string[] = []
  const built: string[] = []
  for (const crate of SHIPPED)
    for (const name of [...new Bun.Glob("**/*.rs").scanSync(join(crates, crate, "src"))].sort()) {
      const file = name.replaceAll("\\", "/")
      if (IS_TEST_FILE.test(file)) continue
      const source = readFileSync(join(crates, crate, "src", name), "utf8").replaceAll("\r\n", "\n")
      const shipped = source.split(INLINE_TESTS, 1)[0] ?? ""
      for (const [index, line] of shipped.split("\n").entries()) {
        const code = line.replace(/\/\/.*$/, "")
        const at = `${crate}/src/${file}:${index + 1}`
        if (CALL.test(code)) calls.push(at)
        if (BUILT.test(code)) built.push(at)
      }
    }
  // Without the renderer's own one this looks for a name that is gone, and would find nothing for ever.
  if (built.length === 0) throw new Error("no Update::Draw is built anywhere: the overlay's protocol was renamed")
  return built.length === 1 ? calls : [...calls, ...built]
}

// `shipped-engine-input`: whether a host can hand the engine a consent. An engine that got none keeps refusing input the
// same way, so its refusal alone would hide that. Every launch variable has a row in core's env.rs or stops the launch.

/** The launch variables that carry a consent. */
export function consentVariables(crates: string): string[] {
  const table = readFileSync(join(crates, "omo-computer-core/src/env.rs"), "utf8")
  const names = [...table.matchAll(/^\s*"(OMO_COMPUTER_\w+)",$/gm)].map(([, name = ""]) => name)
  if (!names.includes("OMO_COMPUTER_BACKEND"))
    throw new Error("core's env.rs has no table of launch variables any more")
  return names.filter((name) => name.includes("CONSENT"))
}
