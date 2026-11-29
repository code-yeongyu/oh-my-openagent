import { afterEach, describe, expect, it } from "bun:test"

import { collect } from "./collect"
import { FakeTarget } from "./fake-target.test-support"
import { createHubHarness, note } from "./hub.test-support"
import { project } from "./project"

const { hub, commit, cleanup } = createHubHarness()
afterEach(cleanup)

const ROOT = "/home/agent/.omo/memory-projection/hub-agent/work"
const TIMEOUT = process.platform === "win32" ? 60_000 : 20_000

describe("collect", () => {
  it(
    "#given a new note and a changed block in the outbox #when collected #then one hub commit through the memory writer carries both and the target sees them",
    async () => {
      const target = new FakeTarget()
      const memory = await hub()
      const domains: string[] = []
      const tracked = {
        ...memory,
        lock: async <T>(domain: string, operation: () => Promise<T>) => (domains.push(domain), operation()),
      }
      await project(target, { hub: tracked })
      const added = note("Learned on the box", "The box builds in 3 minutes.")
      const changed = note("Persona", "I am the hub agent.\nI also work on boxes.")
      await target.files.write(`${ROOT}/outbox/system/learned.md`, added)
      await target.files.write(`${ROOT}/outbox/system/persona.md`, changed)

      const result = await collect(target, { hub: tracked })

      expect(result).toMatchObject({
        kind: "collected",
        applied: true,
        accepted: ["system/learned.md", "system/persona.md"],
      })
      expect(result.kind === "collected" && result.patch).toContain("*** Add File: system/learned.md")
      expect(result.kind === "collected" && result.patch).toContain("*** Update File: system/persona.md")
      expect(domains).toEqual(["memory-write"])
      expect(result.kind === "collected" && result.commit?.affectedPaths).toEqual([
        "system/learned.md",
        "system/persona.md",
      ])
      expect(await memory.repo.show("HEAD", "system/learned.md")).toBe(added)
      expect(await memory.repo.show("HEAD", "system/persona.md")).toBe(changed)
      expect(target.pathsUnder(`${ROOT}/outbox`)).toEqual([`${ROOT}/outbox/.keep`])
      expect(target.files_.get(`${ROOT}/base/system/learned.md`)?.content).toBe(added)
      expect(target.files_.get(`${ROOT}/base/system/learned.md`)?.writable).toBe(false)
    },
    { timeout: TIMEOUT },
  )

  it(
    "#given outbox writes outside the scope and over a base the hub changed #when collected #then neither reaches the hub",
    async () => {
      const target = new FakeTarget()
      const memory = await hub()
      await project(target, { hub: memory })
      await commit(memory, "system/persona.md", note("Persona", "Edited on the hub."))
      await target.files.write(`${ROOT}/outbox/system/persona.md`, note("Persona", "Edited on the box."))
      await target.files.write(`${ROOT}/outbox/people/ann/card.md`, note("Ann", "forged"))
      await target.files.write(`${ROOT}/outbox/reference/x.md`, note("X", "outside"))
      const head = await memory.repo.head()

      const result = await collect(target, { hub: memory })

      expect(result).toMatchObject({
        kind: "collected",
        applied: false,
        accepted: [],
        patch: "",
        skipped: [
          { path: "people/ann/card.md", reason: "outside_scope" },
          { path: "reference/x.md", reason: "outside_scope" },
          { path: "system/persona.md", reason: "stale_base" },
        ],
      })
      expect(await memory.repo.head()).toBe(head)
      expect(target.pathsUnder(`${ROOT}/outbox`)).toHaveLength(4)
    },
    { timeout: TIMEOUT },
  )

  it(
    "#given a foreign target #when collected without apply #then the patch is returned and the hub is untouched until apply is passed",
    async () => {
      const target = new FakeTarget()
      const memory = await hub()
      await project(target, { hub: memory, trust: "foreign" })
      await target.files.write(`${ROOT}/outbox/system/learned.md`, note("Learned", "from a foreign box"))
      const head = await memory.repo.head()

      const held = await collect(target, { hub: memory, trust: "foreign" })
      const applied = await collect(target, { hub: memory, trust: "foreign", apply: true })

      expect(held).toMatchObject({ kind: "collected", applied: false, accepted: ["system/learned.md"] })
      expect(held.kind === "collected" && held.patch).toContain("+from a foreign box")
      expect(applied).toMatchObject({ kind: "collected", applied: true })
      expect(await memory.repo.head()).not.toBe(head)
    },
    { timeout: TIMEOUT },
  )

  it(
    "#given a write the memory writer refuses #when collected #then hub_refused keeps the outbox for a fix",
    async () => {
      const target = new FakeTarget()
      const memory = await hub()
      await project(target, { hub: memory })
      await target.files.write(`${ROOT}/outbox/system/bad.txt`, "not a memory label\n")

      const result = await collect(target, { hub: memory })

      expect(result).toMatchObject({ kind: "refused", code: "hub_refused", details: { accepted: ["system/bad.txt"] } })
      expect(target.files_.has(`${ROOT}/outbox/system/bad.txt`)).toBe(true)
    },
    { timeout: TIMEOUT },
  )

  it(
    "#given no projection #when collected #then it refuses with not_projected",
    async () => {
      const result = await collect(new FakeTarget(), { hub: await hub() })

      expect(result).toMatchObject({ kind: "refused", code: "not_projected" })
    },
    { timeout: TIMEOUT },
  )
})
