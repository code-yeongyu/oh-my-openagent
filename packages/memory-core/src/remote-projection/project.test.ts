import { afterEach, describe, expect, it } from "bun:test"

import { FakeTarget } from "./fake-target.test-support"
import { createHubHarness, SECRET_BODY } from "./hub.test-support"
import { DEFAULT_MEMORY_SCOPE, project, remove } from "./index"

const { hub, commit, cleanup } = createHubHarness()
afterEach(cleanup)

const ROOT = "/home/agent/.omo/memory-projection/hub-agent/work"

describe("project", () => {
  it("#given the default scope #when projected #then only system/ minus personal records reaches the target, read-only", async () => {
    const target = new FakeTarget()
    const result = await project(target, { hub: await hub() })

    expect(result).toMatchObject({ kind: "projected", changed: true, state: { scope: DEFAULT_MEMORY_SCOPE } })
    expect(target.pathsUnder(ROOT)).toEqual([
      `${ROOT}/README.md`,
      `${ROOT}/base/system/persona.md`,
      `${ROOT}/base/system/project/conventions.md`,
      `${ROOT}/outbox/.keep`,
      `${ROOT}/projection.json`,
    ])
    for (const call of target.calls) {
      expect(call).not.toContain(SECRET_BODY)
      expect(call).not.toContain("people/")
      expect(call).not.toContain("human.md")
      expect(call).not.toContain("reference/")
    }
    expect(target.files_.get(`${ROOT}/base/system/persona.md`)?.writable).toBe(false)
    expect(target.readOnlyDirs.has(`${ROOT}/base/system`)).toBe(true)
    expect(target.files_.get(`${ROOT}/outbox/.keep`)?.writable).toBe(true)
  })

  it("#given a projection #when projected again #then nothing is written and the answer is unchanged", async () => {
    const target = new FakeTarget()
    const memory = await hub()
    await project(target, { hub: memory })
    target.calls.length = 0

    const again = await project(target, { hub: memory })

    expect(again).toMatchObject({ kind: "projected", changed: false, added: [], updated: [], removed: [] })
    expect(target.calls.filter((call) => /files\.(write|delete)|chmod/.test(call))).toEqual([])
  })

  it("#given a hub edit and a removed scope path #when projected again #then only the difference is written", async () => {
    const target = new FakeTarget()
    const memory = await hub()
    await project(target, { hub: memory })
    await commit(memory, "system/persona.md", "---\ndescription: Persona\n---\nRenamed.\n")
    target.calls.length = 0

    const result = await project(target, {
      hub: memory,
      scope: { name: "work", paths: ["system/persona.md"] },
    })

    expect(result).toMatchObject({
      changed: true,
      updated: ["system/persona.md"],
      removed: ["system/project/conventions.md"],
    })
    expect(target.files_.get(`${ROOT}/base/system/persona.md`)?.content).toContain("Renamed.")
    expect(target.pathsUnder(`${ROOT}/base`)).toEqual([`${ROOT}/base/system/persona.md`])
    expect(target.files_.get(`${ROOT}/base/system/persona.md`)?.writable).toBe(false)
  })

  it("#given a scope that names a personal record #when projected onto a device or a foreign target #then only the device receives it", async () => {
    const memory = await hub()
    const scope = { name: "people", paths: ["people/"] }
    const device = new FakeTarget()
    const foreign = new FakeTarget()

    const onDevice = await project(device, { hub: memory, scope })
    const onForeign = await project(foreign, { hub: memory, scope, trust: "foreign" })

    expect(onDevice).toMatchObject({ kind: "projected", state: { paths: ["people/ann/card.md"] } })
    expect(onForeign).toMatchObject({ kind: "refused", code: "personal_on_foreign" })
    expect(foreign.calls.filter((call) => call.includes("files.write"))).toEqual([])
  })

  it("#given invalid scopes and a root owned by another scope #when projected #then each is a typed refusal naming the next call", async () => {
    const memory = await hub()
    const target = new FakeTarget()
    await project(target, { hub: memory, root: "/srv/p" })

    const traversal = await project(target, { hub: memory, scope: { name: "x", paths: ["../etc/"] } })
    const other = await project(target, { hub: memory, root: "/srv/p", scope: { name: "other", paths: ["system/"] } })

    expect(traversal).toMatchObject({ kind: "refused", code: "invalid_scope", details: { problem: "invalid_path" } })
    expect(other).toMatchObject({ kind: "refused", code: "other_projection" })
    expect(other.kind === "refused" && other.next_action.length > 0).toBe(true)
  })

  it("#given a target whose write fails #when projected #then the refusal is target_failed and nothing is claimed", async () => {
    const target = new FakeTarget()
    target.faults = [{ call: "files.write" }]

    const result = await project(target, { hub: await hub() })

    expect(result).toMatchObject({ kind: "refused", code: "target_failed", details: { call: "files.write" } })
    expect(target.files_.has(`${ROOT}/projection.json`)).toBe(false)
  })
})

describe("remove", () => {
  it("#given a projection #when removed #then the tree is gone, read back, and a second remove changes nothing", async () => {
    const target = new FakeTarget()
    const memory = await hub()
    await project(target, { hub: memory })

    const first = await remove(target, { hub: memory })
    const second = await remove(target, { hub: memory })

    expect(first).toEqual({ kind: "removed", changed: true, root: ROOT })
    expect(target.pathsUnder(ROOT)).toEqual([])
    expect(target.dirs.has(ROOT)).toBe(false)
    expect(target.dirs.has("/home/agent/.omo/memory-projection")).toBe(false)
    expect(target.dirs.has("/home/agent/.omo")).toBe(true)
    expect(second).toEqual({ kind: "removed", changed: false, root: ROOT })
  })

  it("#given an uncollected outbox write #when removed #then it refuses until discard is passed", async () => {
    const target = new FakeTarget()
    const memory = await hub()
    await project(target, { hub: memory })
    await target.files.write(`${ROOT}/outbox/system/new.md`, "---\ndescription: New\n---\nbody\n")

    const refused = await remove(target, { hub: memory })
    const discarded = await remove(target, { hub: memory, discard: true })

    expect(refused).toMatchObject({
      kind: "refused",
      code: "uncollected_writes",
      details: { pending: ["system/new.md"] },
    })
    expect(discarded).toMatchObject({ kind: "removed", changed: true })
    expect(target.pathsUnder(ROOT)).toEqual([])
  })
})

it("rejects even explicit scope entries for the operation log before contacting a target", async () => {
  // given
  const memory = await hub({ "agreements.ops": "{}\n" })
  const target = new FakeTarget()
  // when
  const result = await project(target, { hub: memory, scope: { name: "work", paths: ["agreements.ops"] } })
  // then
  expect(result).toMatchObject({ kind: "refused", code: "invalid_scope" })
  expect(target.calls).toEqual([])
})
