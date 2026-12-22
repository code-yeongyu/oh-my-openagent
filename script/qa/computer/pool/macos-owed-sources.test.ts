import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"

import { MACOS_LEGS } from "./macos-live-set.ts"
import { consentVariables, markSenders } from "./macos-owed-sources.ts"

const root = mkdtempSync(join(tmpdir(), "owed-sources-"))
afterAll(() => rmSync(root, { recursive: true, force: true }))

const RENDERER = `/// [\`Renderer::draw\`] sends one sample.
pub fn draw(&mut self) {
    self.send(Update::Draw {
        display,
    })?;
    match update { Update::Draw { .. } => {} }
}
`

/** A crates directory with the shipped renderer and `files` beside it. */
function crates(files: Readonly<Record<string, string>>): string {
  const dir = mkdtempSync(join(root, "crates-"))
  const all = {
    "omo-computer-backend-macos/src/presence/mod.rs": RENDERER,
    "omo-computer-engine/src/main.rs": "",
    "omo-computer-session/src/lib.rs": "",
    ...files,
  }
  for (const [name, source] of Object.entries(all)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true })
    writeFileSync(join(dir, name), source)
  }
  return dir
}

const CRATES = resolve(import.meta.dir, "../../../../crates")
const isOwed = (name: string): boolean => MACOS_LEGS.some((leg) => leg.leg === name && "owed" in leg)

describe("whether a host can hand the engine a consent", () => {
  test("shipped-engine-input is owed exactly while no launch variable carries one", () => {
    expect({ variables: consentVariables(CRATES), isOwed: isOwed("shipped-engine-input") }).toEqual({
      variables: [],
      isOwed: true,
    })
  })

  test("a consent variable is found by its row, and a table that is gone is an error", () => {
    const row = (name: string): string => `    seam(\n        "${name}",\n        SeamPhase::Launch,\n    ),\n`
    const env = "omo-computer-core/src/env.rs"
    const table = row("OMO_COMPUTER_BACKEND") + row("OMO_COMPUTER_CONSENT_FILE") + "// OMO_COMPUTER_CONSENT_KEY\n"
    expect(consentVariables(crates({ [env]: table }))).toEqual(["OMO_COMPUTER_CONSENT_FILE"])
    expect(() => consentVariables(crates({ [env]: "" }))).toThrow("no table")
  })
})

describe("who sends the macOS overlay a cursor mark", () => {
  test("lease-cursor is owed exactly while nothing that ships does", () => {
    expect({ senders: markSenders(CRATES), isOwed: isOwed("lease-cursor") }).toEqual({ senders: [], isOwed: true })
  })

  test.each([
    ["a call", "omo-computer-engine/src/overlay.rs", "fn tick() {\n    renderer.draw(1, x, y, action)?;\n}\n", 2],
    ["the method by path", "omo-computer-session/src/feed.rs", "let send = Renderer::draw;\n", 1],
    ["a surface that draws for itself", "omo-computer-backend-macos/src/presence/overlay.rs", "\nself.draw(at)\n", 2],
  ])("%s is found", (_how, file, source, line) => {
    expect(markSenders(crates({ [file]: source }))).toEqual([`${file}:${line}`])
  })

  test("a second builder of the message is found beside the renderer's own", () => {
    const file = "omo-computer-backend-macos/src/presence/feed.rs"
    expect(markSenders(crates({ [file]: "let update = Update::Draw { display };\n" }))).toEqual([
      `${file}:1`,
      "omo-computer-backend-macos/src/presence/mod.rs:3",
    ])
  })

  test("tests, comments and other names are not senders", () => {
    const quiet = crates({
      "omo-computer-backend-macos/src/presence/tests.rs": "renderer.draw(1)",
      "omo-computer-session/src/mutate/tests/feed.rs": "renderer.draw(1)",
      "omo-computer-session/src/feed_tests.rs": "renderer.draw(1)",
      "omo-computer-engine/src/feed.rs":
        "// renderer.draw(1)\npixels::draw_crosshair(1);\n#[cfg(test)]\nmod tests {\n    r.draw(1);\n}\n",
    })
    expect(markSenders(quiet)).toEqual([])
  })

  test("a renamed protocol is an error, never an empty answer", () => {
    const renamed = crates({ "omo-computer-backend-macos/src/presence/mod.rs": "self.send(Update::Paint { at })" })
    expect(() => markSenders(renamed)).toThrow("was renamed")
  })
})
