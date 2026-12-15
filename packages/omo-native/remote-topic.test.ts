import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { startFakeOwner } from "../device-service-core/test/local-api/conformance/fake-owner.ts"
import { REMOTE_EXIT } from "./remote-exit"
import { runTopicVerb } from "./remote-topic"
import { owners, privateDir, useRemoteCliCleanup } from "./test/remote-cli-harness"
import { PEER, personWorld } from "./test/remote-person-world"

// #16192: `omo remote topic` over the omo SDK's deviceService.topics rows and the conformance owner, which appends a send to the topic's
// inbox in its state dir as the target device's service would; a watch on the same state dir then reads it.

useRemoteCliCleanup()

// A person's terminal: the SDK refuses topics inside an agent session (its markers), so the run clears them.
const AGENT_MARKERS = ["PI_CODING_AGENT", "AI_AGENT", "CI"] as const
const saved: Record<string, string | undefined> = {}
beforeEach(() => {
  for (const name of AGENT_MARKERS) {
    saved[name] = process.env[name]
    delete process.env[name]
  }
})
afterEach(() => {
  for (const name of AGENT_MARKERS) if (saved[name] !== undefined) process.env[name] = saved[name]
})

// What `omo remote topic <args>` answers over the SDK against this state dir: its exit code and what it printed.
const run = async (args: readonly string[], stateDir: string) => {
  const out: string[] = []
  const err: string[] = []
  const code = await runTopicVerb(
    {
      output: (line) => out.push(line),
      error: (line) => err.push(line),
      env: { HOME: stateDir, USERPROFILE: stateDir, OMO_DEVICE_SERVICE_STATE_DIR: stateDir },
    },
    args.slice(1),
  )
  return { code, out, err }
}

const onOwner = async () => {
  const owner = await startFakeOwner({
    stateDir: privateDir(),
    world: { ...personWorld(), machine: { devices: [PEER] } },
  })
  owners.push(owner)
  return owner
}

describe("omo remote topic", () => {
  test("#given a device the account lists #when a JSON body is sent with --json #then one JSON value names its seq and the inbox holds the body", async () => {
    const owner = await onOwner()
    const sent = await run(["topic", "send", PEER, "chat", '{"text":"hi"}', "--json"], owner.stateDir)
    expect(sent.code).toBe(REMOTE_EXIT.ok)
    expect(JSON.parse(sent.out.join("\n"))).toEqual({ device: PEER, topic: "chat", seq: 1 })
    const inbox = readFileSync(join(owner.stateDir, "machine", "inbox", "chat.jsonl"), "utf8").trim()
    expect(JSON.parse(inbox)).toMatchObject({ seq: 1, body: { text: "hi" } })
  })

  test("#given a message on the inbox #when watch takes --count 1 --json #then it prints that message and ends with its resume seq", async () => {
    const owner = await onOwner()
    await run(["topic", "send", PEER, "chat", "42"], owner.stateDir)
    const watched = await run(["topic", "watch", "chat", "--count", "1", "--json"], owner.stateDir)
    expect(watched.code).toBe(REMOTE_EXIT.ok)
    expect(JSON.parse(watched.out.join("\n"))).toMatchObject({ seq: 1, topic: "chat", body: 42 })
    expect(watched.err.join("\n")).toContain("--after 1")
  })

  test("watches print each caller's own history and resume sequence", async () => {
    const owner = await onOwner()
    await run(["topic", "send", PEER, "chat", "1"], owner.stateDir)
    await run(["topic", "send", PEER, "chat", "2"], owner.stateDir)
    const watches = await Promise.all([
      run(["topic", "watch", "chat", "--after", "0", "--count", "2", "--json"], owner.stateDir),
      run(["topic", "watch", "chat", "--after", "1", "--count", "1", "--json"], owner.stateDir),
    ])
    expect(watches.map((watch) => watch.code)).toEqual([REMOTE_EXIT.ok, REMOTE_EXIT.ok])
    expect(watches.map((watch) => watch.out.map((line) => JSON.parse(line).seq))).toEqual([[1, 2], [2]])
  })

  test("#given a body that is not JSON, or a missing argument #when topic runs #then it is a usage error and nothing is sent", async () => {
    const owner = await onOwner()
    expect((await run(["topic", "send", PEER, "chat", "not json"], owner.stateDir)).code).toBe(REMOTE_EXIT.usage)
    expect((await run(["topic", "send", PEER, "chat"], owner.stateDir)).code).toBe(REMOTE_EXIT.usage)
    expect((await run(["topic", "watch", "chat", "--count", "0"], owner.stateDir)).code).toBe(REMOTE_EXIT.usage)
    expect(owner.state.log).not.toContain("machine.batch")
  })
})
