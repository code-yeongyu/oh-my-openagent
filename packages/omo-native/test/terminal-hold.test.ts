import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"

import type { Refused } from "../../omo-senpi/src/components/omo-sdk/terminal-check/check"
import { heldForShippedVerb } from "../terminal-hold"

// Security design section 10: the holds keep today's print for the shipped CLI verbs in a held context where nothing
// points to an agent harness; one of our own panes is never held; and no SDK call can reach the holds at all.

const refusal = (
  step: Refused["step"],
  reason: Refused["reason"],
  holder_class?: Refused["holder_class"],
): Refused => ({
  admitted: false,
  code: "terminal_not_admitted",
  step,
  reason,
  ...(holder_class === undefined ? {} : { holder_class }),
})

describe("the rollout holds of the shipped CLI verbs", () => {
  test.each([
    [refusal(3, "holder_unlisted", "multiplexer"), "today"],
    [refusal(3, "holder_unlisted", "remote_login"), "today"],
    [refusal(3, "holder_unlisted", "editor_terminal"), "today"],
    [refusal(3, "holder_unlisted", "unlisted"), "today"],
    [refusal(3, "platform_unsupported"), "today"],
    [refusal(3, "holder_unlisted", "product_pane"), "refuse"],
    [refusal(3, "serial_console"), "refuse"],
    [refusal(3, "holder_unreadable"), "refuse"],
    [refusal(2, "walk_unreadable"), "refuse"],
    [refusal(2, "agent_harness_on_walk"), "refuse"],
    [refusal(1, "no_controlling_terminal"), "refuse"],
    [refusal(1, "not_foreground"), "refuse"],
  ] as const)("#given %o with no agent marker on macOS #then the verb answers %s", (answer, expected) => {
    expect(heldForShippedVerb(answer, {}, "darwin")).toBe(expected)
  })

  test("#given Windows, where 5.2 admits no terminal #then the verbs keep today's behaviour", () => {
    expect(heldForShippedVerb(refusal(3, "platform_unsupported"), {}, "win32")).toBe("today")
  })

  // The security owner's ruling on #15644: the change that admits the first Linux terminal hosts retires the holds on
  // Linux for every verb that uses them, so a refused Linux terminal refuses, whatever the refusal.
  test.each([
    [refusal(3, "holder_unlisted", "unlisted")],
    [refusal(3, "holder_unlisted", "multiplexer")],
    [refusal(3, "holder_unlisted", "remote_login")],
    [refusal(3, "holder_unlisted", "editor_terminal")],
    [refusal(3, "platform_unsupported")],
  ] as const)("#given %o on Linux #then the verb refuses", (answer) => {
    expect(heldForShippedVerb(answer, {}, "linux")).toBe("refuse")
  })

  test.each([["PI_CODING_AGENT"], ["AI_AGENT"], ["CI"]])(
    "#given the %s marker in a held context #then the verb refuses",
    (marker) => {
      expect(heldForShippedVerb(refusal(3, "platform_unsupported"), { [marker]: "" }, "darwin")).toBe("refuse")
      expect(heldForShippedVerb(refusal(3, "holder_unlisted", "multiplexer"), { [marker]: "1" }, "darwin")).toBe(
        "refuse",
      )
    },
  )
})

// Every module an entry can load, by static and dynamic import, following only files inside this repository.
function reachable(entries: readonly string[]): Set<string> {
  const transpilers = {
    ts: new Bun.Transpiler({ loader: "ts" }),
    tsx: new Bun.Transpiler({ loader: "tsx" }),
    js: new Bun.Transpiler({ loader: "js" }),
  }
  const repo = resolve(import.meta.dir, "..", "..", "..")
  const seen = new Set<string>()
  const queue = [...entries]
  for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
    if (seen.has(file)) continue
    seen.add(file)
    const extension = /\.(?:m|c)?([jt]sx?)$/.exec(file)?.[1]
    if (extension === undefined) continue
    const transpiler =
      extension === "tsx" ? transpilers.tsx : extension.startsWith("t") ? transpilers.ts : transpilers.js
    for (const { path } of transpiler.scanImports(readFileSync(file, "utf8"))) {
      let target: string
      try {
        target = Bun.resolveSync(path, dirname(file))
      } catch (error) {
        if (error instanceof Error) continue
        throw error
      }
      if (target.startsWith(repo) && !target.split(/[\\/]/).includes("node_modules")) queue.push(target)
    }
  }
  return seen
}

describe("no SDK call can reach the holds", () => {
  test("#given the SDK root entry and the terminal-check modules #then none of them loads the holds module", () => {
    const senpi = join(import.meta.dir, "..", "..", "omo-senpi", "src")
    const graph = reachable([
      join(senpi, "extension", "omo-sdk.ts"),
      join(senpi, "components", "omo-sdk", "terminal-check", "check.ts"),
      join(senpi, "components", "omo-sdk", "terminal-check", "os", "index.ts"),
    ])
    expect(graph.size).toBeGreaterThan(50)
    expect(graph.has(join(senpi, "components", "omo-sdk", "terminal-check", "check.ts"))).toBe(true)
    expect(graph.has(resolve(import.meta.dir, "..", "terminal-hold.ts"))).toBe(false)
  })
})
