import { describe, expect, test } from "bun:test"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { startFakeOwner, type FakeOwner } from "../../device-service-core/test/local-api/conformance/fake-owner.ts"
import { refuse } from "../../device-service-core/test/local-api/conformance/fake-owner-state.ts"
import { defaultWorld } from "../../device-service-core/test/local-api/conformance/world.ts"
import { ENDPOINTS_NOT_REGISTERED_EXIT } from "../remote-endpoints"
import { REMOTE_EXIT } from "../remote-cli"
import { AGENT_DIR, owners, privateDir, run, useRemoteCliCleanup } from "./remote-cli-harness"

// omo#15665: `omo remote endpoints [forget <agent-dir> [--force]]` over the conformance owner. The running omo's own
// agent dir is the harness bootstrap's AGENT_DIR.

useRemoteCliCleanup()

const WORK = "/home/user/work/agent"

async function ownerWith(dirs: readonly string[], serviceVersion = "0.1.54"): Promise<FakeOwner> {
  const owner = await startFakeOwner({
    stateDir: privateDir(),
    world: { ...defaultWorld(), service_version: serviceVersion },
  })
  owners.push(owner)
  for (const dir of dirs) owner.state.endpoints.add(dir)
  return owner
}

const endpointRequests = (owner: FakeOwner) => owner.state.log.filter((type) => type.startsWith("endpoints."))
const registered = (owner: FakeOwner) => [...owner.state.endpoints].toSorted()

describe("omo remote endpoints", () => {
  test("lists the registered agent dirs one per line, and --json prints the array", async () => {
    const owner = await ownerWith([WORK, AGENT_DIR])
    const human = await run(["endpoints"], owner.stateDir)
    expect([human.code, human.out]).toEqual([REMOTE_EXIT.ok, [AGENT_DIR, WORK]])
    const json = await run(["endpoints", "--json"], owner.stateDir)
    expect([json.code, json.out.map((line) => JSON.parse(line))]).toEqual([REMOTE_EXIT.ok, [[AGENT_DIR, WORK]]])
  })

  test("forget withdraws exactly that dir, leaves the others, and never touches the directory", async () => {
    const profile = privateDir()
    writeFileSync(join(profile, "marker"), "kept")
    const owner = await ownerWith([AGENT_DIR, profile, WORK])
    const result = await run(["endpoints", "forget", profile, "--json"], owner.stateDir)
    expect(result.code).toBe(REMOTE_EXIT.ok)
    expect(result.out.map((line) => JSON.parse(line))).toEqual([
      { agent_dir: profile, withdrawn: true, agent_dirs: [AGENT_DIR, WORK].toSorted() },
    ])
    expect(registered(owner)).toEqual([AGENT_DIR, WORK].toSorted())
    expect(endpointRequests(owner)).toEqual(["endpoints.list", "endpoints.unregister", "endpoints.list"])
    expect(existsSync(profile) && readFileSync(join(profile, "marker"), "utf8")).toBe("kept")
  })

  test("a dir the service does not list is reported not registered, and no unregister is sent", async () => {
    const owner = await ownerWith([AGENT_DIR, WORK])
    const result = await run(["endpoints", "forget", "/tmp/gone/agent"], owner.stateDir)
    expect(result.code).toBe(ENDPOINTS_NOT_REGISTERED_EXIT)
    expect(result.err.join("\n")).toContain("not registered")
    expect(endpointRequests(owner)).toEqual(["endpoints.list"])
    expect(registered(owner)).toEqual([AGENT_DIR, WORK].toSorted())
  })

  test.each(["agent", "./work/agent", "/home/user/../user/work/agent"])(
    "%p is refused as a usage error before the service is contacted",
    async (path) => {
      const owner = await ownerWith([WORK])
      const result = await run(["endpoints", "forget", path], owner.stateDir)
      expect(result.code).toBe(REMOTE_EXIT.usage)
      expect(owner.state.log).toEqual([])
    },
  )

  test("this omo's own agent dir is refused before connecting unless --force is given", async () => {
    const owner = await ownerWith([AGENT_DIR, WORK])
    const refused = await run(["endpoints", "forget", AGENT_DIR], owner.stateDir)
    expect(refused.code).toBe(REMOTE_EXIT.usage)
    expect(owner.state.log).toEqual([])
    const forced = await run(["endpoints", "forget", AGENT_DIR, "--force"], owner.stateDir)
    expect(forced.code).toBe(REMOTE_EXIT.ok)
    expect(registered(owner)).toEqual([WORK])
  })

  test("a service older than 0.1.35 answers unknown_type: reported as unavailable, sent once, nothing withdrawn", async () => {
    const owner = await ownerWith([AGENT_DIR, WORK], "0.1.34")
    const result = await run(["endpoints", "forget", WORK], owner.stateDir)
    expect(result.code).toBe(REMOTE_EXIT.unavailable)
    expect(result.err.join("\n")).toContain("Update OmO")
    expect(endpointRequests(owner)).toEqual(["endpoints.list"])
    expect(registered(owner)).toEqual([AGENT_DIR, WORK].toSorted())
  })
  test("a trailing slash still names the listed dir, and the listed spelling is what is withdrawn", async () => {
    const owner = await ownerWith([AGENT_DIR, WORK])
    const result = await run(["endpoints", "forget", `${WORK}/`, "--json"], owner.stateDir)
    expect(result.code).toBe(REMOTE_EXIT.ok)
    expect(JSON.parse(result.out[0] ?? "{}")).toMatchObject({ agent_dir: WORK, withdrawn: true })
    expect(registered(owner)).toEqual([AGENT_DIR])
  })

  test("a refusal prints its code only, never the service's own text", async () => {
    const owner = await startFakeOwner({
      stateDir: privateDir(),
      world: defaultWorld(),
      intercept: (_state, _conn, request) =>
        request.type === "endpoints.unregister" ? refuse("forbidden", "SECRET-DETAIL-FROM-THE-SERVICE") : undefined,
    })
    owners.push(owner)
    owner.state.endpoints.add(WORK)
    const result = await run(["endpoints", "forget", WORK, "--json"], owner.stateDir)
    expect(result.code).toBe(REMOTE_EXIT.failed)
    expect([...result.out, ...result.err].join("\n")).not.toContain("SECRET-DETAIL")
    expect(result.err.join("\n")).toContain("(forbidden)")
  })
})
