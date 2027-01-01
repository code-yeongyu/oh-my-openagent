import { describe, expect, test } from "bun:test"

import { GitMemoryRepo } from "@oh-my-opencode/memory-core"

import { MemoryFakeExtensionAPI } from "../memory.test-support"
import { fakeCommandContext, fakeDeps, invoke, seededRepo, tempIdentity } from "./commands.test-support"
import { renderPersonCard, renderRoster } from "./people-render"
import { registerPeopleCommand } from "./people"
import { derivePeopleGraph, resolvePersonQuery } from "./people-runtime"
import { LIMITS, peopleFixture, tempDirs } from "./people.test-support"

describe("people graph derivation", () => {
  test("#given three cards with four RELATIONSHIP lines #when the graph is derived #then nodes and edges match those lines exactly", async () => {
    // given
    const identity = await peopleFixture()
    const deps = fakeDeps(identity)

    // when
    const graph = await derivePeopleGraph(deps, identity, LIMITS)

    // then
    expect(graph.nodes.map((node) => node.slug).sort()).toEqual(["human", "jane-doe", "nia-blank", "sam-rivers"])
    expect(graph.edges).toEqual([
      { source: "human", predicate: "works-with", target: "jane-doe", targetSlug: "jane-doe" },
      { source: "human", predicate: "mentors", target: "sam-rivers", targetSlug: "sam-rivers" },
      { source: "jane-doe", predicate: "reports-to", target: "human", targetSlug: "human" },
      { source: "sam-rivers", predicate: "collaborates", target: "unknown-person", targetSlug: undefined },
    ])
  }, 30_000)

  test("#given a repository without any card #when the graph is derived #then it holds no node and no edge", async () => {
    // given
    const { root, identity } = await tempIdentity()
    tempDirs.push(root)
    await seededRepo(identity, [{ relativePath: "system/persona.md", content: "---\ndescription: P\n---\nbody\n" }])
    const deps = fakeDeps(identity)

    // when
    const graph = await derivePeopleGraph(deps, identity, LIMITS)

    // then
    expect(graph.nodes).toEqual([])
    expect(graph.edges).toEqual([])
  }, 30_000)
})

describe("person query resolution", () => {
  test("#given an alias #when the query resolves #then it hits the owning slug", async () => {
    // given
    const identity = await peopleFixture()
    const graph = await derivePeopleGraph(fakeDeps(identity), identity, LIMITS)

    // when
    const resolved = resolvePersonQuery(graph.nodes, "jd")

    // then
    expect(resolved).toEqual({ kind: "hit", slug: "jane-doe" })
  }, 30_000)

  test("#given an unknown name #when the query resolves #then it misses with close slugs", async () => {
    // given
    const identity = await peopleFixture()
    const graph = await derivePeopleGraph(fakeDeps(identity), identity, LIMITS)

    // when
    const resolved = resolvePersonQuery(graph.nodes, "jane doh")

    // then
    expect(resolved).toEqual({ kind: "miss", close: ["jane-doe"] })
  }, 30_000)
})

describe("/people command", () => {
  test("#given a fixture repository #when /people runs #then the derived roster and edge sets are surfaced through one notification", async () => {
    // given
    const identity = await peopleFixture()
    const deps = fakeDeps(identity)
    const pi = new MemoryFakeExtensionAPI()
    registerPeopleCommand(pi, deps)
    const ctx = fakeCommandContext()

    // when
    const graph = await derivePeopleGraph(deps, identity, LIMITS)
    const text = await invoke(pi, "people", "", ctx)

    // then
    expect(new Set(graph.nodes.map((node) => node.slug))).toEqual(new Set(["human", "jane-doe", "nia-blank", "sam-rivers"]))
    expect(new Set(graph.edges.map((edge) => `${edge.source}:${edge.predicate}:${edge.target}`))).toEqual(new Set([
      "human:works-with:jane-doe",
      "human:mentors:sam-rivers",
      "jane-doe:reports-to:human",
      "sam-rivers:collaborates:unknown-person",
    ]))
    expect(ctx.ui.notifications).toEqual([{ message: text, level: "info" }])
  }, 30_000)

  test("#given an unknown name #when /people runs #then the structural query miss and error notification preserve close slugs", async () => {
    // given
    const identity = await peopleFixture()
    const deps = fakeDeps(identity)
    const pi = new MemoryFakeExtensionAPI()
    registerPeopleCommand(pi, deps)
    const ctx = fakeCommandContext()

    // when
    const graph = await derivePeopleGraph(deps, identity, LIMITS)
    const resolution = resolvePersonQuery(graph.nodes, "jane doh")
    const text = await invoke(pi, "people", "jane doh", ctx)

    // then
    expect(resolution).toEqual({ kind: "miss", close: ["jane-doe"] })
    expect(ctx.ui.notifications).toEqual([{ message: text, level: "error" }])
  }, 30_000)

  test("#given a card line carrying an aws key #when /people renders the card #then the key is masked", async () => {
    // given
    // given: a card committed before secret screening existed, so the repo has no screening hook
    const { root, identity } = await tempIdentity()
    tempDirs.push(root)
    await new GitMemoryRepo({ dir: identity.identityPaths.repo, agentId: identity.identity, installHooks: () => undefined }).init({
      seedFiles: [
        {
          relativePath: "people/alice-wong/card.md",
          content: ["---", "description: Person - Alice Wong", "kind: person", "---", "", "IDENTITY: engineer", "ATTRIBUTE: AKIAABCDEFGHIJKLMNOP", ""].join("\n"),
        },
      ],
    })
    const deps = fakeDeps(identity)
    const pi = new MemoryFakeExtensionAPI()
    registerPeopleCommand(pi, deps)
    const ctx = fakeCommandContext()

    // when
    const text = await invoke(pi, "people", "alice-wong", ctx)

    // then
    expect(text).not.toContain("AKIAABCDEFGHIJKLMNOP")
    expect(text).toContain("***")
    expect(ctx.ui.notifications.at(-1)).toEqual({ message: text, level: "info" })
  }, 30_000)
})

test("the roster and card keep a person's name on one line in plain text", () => {
  // given
  const node = {
    slug: "example",
    displayName: "예시\n\u001b[32m이름\u001b[0m\u202e",
    aliases: ["별\u0007명"],
    path: "people/example/card.md",
    kind: "person",
    state: "committed" as const,
  }

  // when
  const roster = renderRoster({ nodes: [node], edges: [], diagnostics: [] })
  const card = renderPersonCard(node, [], [], [])

  // then
  for (const text of [roster, card]) {
    expect(text).toContain("예시 이름")
    expect(text).toContain("별명")
    expect(text).not.toMatch(/[\u001b\u0007\u202e]|\[0m/)
  }
})
