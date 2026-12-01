import { afterEach, describe, expect, test } from "bun:test"

import { assembleOmoSdk } from "../omo-sdk/assembly"
import type { AliasHolder } from "./remote/ports"
import { createRemoteThreadFixture } from "./thread-remote-fixture"

// #15974: threads.aliases.resolve, set and clear on the omo SDK root, over the account's alias registry the thread tools
// set an alias through. set is thread_rename's alias branch: it changes the alias and not the name.

const { account, surface, cleanup } = createRemoteThreadFixture()
afterEach(cleanup)

function world(
  held: Readonly<Record<string, AliasHolder>> = {},
  options: { readonly noRegistry?: true; readonly principal?: { kind: "session"; session_id: string } } = {},
) {
  const aliases = new Map(Object.entries(held))
  const a = account({ aliases, ...(options.noRegistry === undefined ? {} : { noRegistry: true }) })
  const s = surface(a.remote)
  const root = assembleOmoSdk(
    {
      agentDir: s.agentDir,
      cwd: process.cwd(),
      uid: 501,
      user: "qa",
      ...(options.principal === undefined ? {} : { principal: options.principal }),
      ports: { host: s.host, store: s.store, remote: a.remote },
    },
    {},
  )
  return { root, aliases }
}

const HERE: AliasHolder = { session_id: "dur-local", device: "a" }

describe("threads.aliases on the root (#15974)", () => {
  test("#given an alias the registry holds #when it is resolved #then the answer names its thread and device", async () => {
    const { root } = world({ rev: HERE })
    expect(await root.threads.aliases.resolve({ alias: "rev" })).toEqual({
      kind: "ok",
      thread: "dur-local",
      alias: "rev",
      device: "a",
    })
  })

  test("#given an alias nobody holds #when it is resolved #then not_found", async () => {
    const { root } = world()
    expect(await root.threads.aliases.resolve({ alias: "free" })).toMatchObject({
      kind: "error",
      error: { code: "not_found" },
    })
  })

  test("#given no alias registry #when an alias is resolved or cleared #then unsupported, naming the aliases feature", async () => {
    const { root } = world({}, { noRegistry: true })
    for (const answer of [
      await root.threads.aliases.resolve({ alias: "rev" }),
      await root.threads.aliases.clear({ thread: "dur-local" }),
    ])
      expect(answer).toMatchObject({ kind: "error", error: { code: "unsupported", details: { feature: "aliases" } } })
  })

  test("#given a thread with no alias #when an alias is set #then the registry holds it for the thread and the answer names it", async () => {
    const { root, aliases } = world()
    expect(await root.threads.aliases.set({ thread: "dur-local", alias: "rev" })).toEqual({
      kind: "ok",
      thread: "dur-local",
      alias: "rev",
    })
    expect(aliases.get("rev")?.session_id).toBe("dur-local")
  })

  test("#given a thread that holds an alias #when another is set #then the old one is renamed, not kept", async () => {
    const { root, aliases } = world({ old: HERE })
    await root.threads.aliases.set({ thread: "dur-local", alias: "rev" })
    expect([...aliases.keys()]).toEqual(["rev"])
  })

  test("#given an alias another thread holds #when it is set #then alias_taken and the registry is unchanged", async () => {
    const { root, aliases } = world({ rev: { session_id: "dur-other", device: "a" } })
    expect(await root.threads.aliases.set({ thread: "dur-local", alias: "rev" })).toMatchObject({
      kind: "error",
      error: { code: "alias_taken" },
    })
    expect(aliases.get("rev")?.session_id).toBe("dur-other")
  })

  test("#given a script and no thread #when an alias is set #then caller_context_missing: a script is no session", async () => {
    const { root } = world()
    expect(await root.threads.aliases.set({ alias: "rev" })).toMatchObject({
      kind: "error",
      error: { code: "caller_context_missing" },
    })
  })

  test("#given a thread that holds an alias #when it is cleared #then the registry releases it and the answer names it", async () => {
    const { root, aliases } = world({ rev: HERE })
    expect(await root.threads.aliases.clear({ thread: "dur-local" })).toEqual({
      kind: "ok",
      thread: "dur-local",
      alias: "rev",
    })
    expect(aliases.has("rev")).toBe(false)
  })

  test("#given a thread that holds no alias #when it is cleared #then the answer says none and nothing changes", async () => {
    const { root, aliases } = world({ rev: { session_id: "dur-other", device: "a" } })
    expect(await root.threads.aliases.clear({ thread: "dur-local" })).toEqual({
      kind: "ok",
      thread: "dur-local",
      alias: null,
    })
    expect(aliases.get("rev")?.session_id).toBe("dur-other")
  })

  test("#given a session root #when it resolves an alias #then it gets the identifiers, and set and clear are not served to it", async () => {
    const { root } = world({ rev: HERE }, { principal: { kind: "session", session_id: "session-1" } })
    expect(await root.threads.aliases.resolve({ alias: "rev" })).toEqual({
      kind: "ok",
      thread: "dur-local",
      alias: "rev",
      device: "a",
    })
    expect(await root.threads.aliases.clear({ thread: "dur-local" })).toMatchObject({
      kind: "error",
      error: { code: "sender_not_allowed" },
    })
  })
})
