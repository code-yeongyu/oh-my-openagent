import { afterEach, describe, expect, setSystemTime, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { FakeExtensionAPI } from "../../../test-support/fake-extension-api"
import type { ComponentContext } from "../../extension/types"
import { registerDelegatedProviderGate } from "./delegated-provider-gate"
import { createTaskComponent } from "./index"

// omo#10378: a task child that runs omo (its own process, a shared-host session, a DAG child, a team member) holds each
// provider request it sends to the task.allowedProviders read at that request. A session is a task child when its
// header names `spawnedBy` OR omo launched it as one (its session role), so a child whose ancestry an older engine
// dropped is still held. The refusal carries the name senpi's runner rethrows instead of sending the request.

const tempRoots: string[] = []
afterEach(() => {
  setSystemTime()
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function projectWithAllowlist(allowedProviders: readonly string[]): string {
  const cwd = mkdtempSync(join(tmpdir(), "omo-senpi-provider-gate-"))
  tempRoots.push(cwd)
  writeAllowlist(cwd, allowedProviders)
  return cwd
}

function writeAllowlist(cwd: string, allowedProviders: readonly string[]): void {
  mkdirSync(join(cwd, ".omo"), { recursive: true })
  writeFileSync(join(cwd, ".omo", "omo.jsonc"), JSON.stringify({ task: { allowedProviders } }))
}

async function registerDagChild(cwd: string): Promise<FakeExtensionAPI> {
  const pi = new FakeExtensionAPI()
  Object.defineProperty(pi, "sessionContext", { value: { role: "dag_child", task_id: "st_1", state_dir: cwd } })
  const ctx: ComponentContext = {
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    config: { getFlag: (name) => pi.getFlag(name) },
    getCapturedTools: () => [],
  }
  await createTaskComponent({ resolveCwd: () => cwd, engineRefusesProviderRequests: REFUSES }).register(pi, ctx)
  return pi
}

const UNLISTED = { type: "before_provider_request", payload: {}, model: { provider: "opengateway", id: "glm-5.3" } }
const LISTED = { type: "before_provider_request", payload: {}, model: { provider: "opencodex", id: "glm-5.3" } }
const REFUSES = () => true
const CANNOT_REFUSE = () => false

function sessionWithHeader(header: Record<string, unknown>) {
  return { sessionManager: { getHeader: () => header } }
}
const CHILD = sessionWithHeader({
  type: "session",
  spawnedBy: { parentSessionId: "p", rootSessionId: "p", taskId: "t" },
})
const ROOT = sessionWithHeader({ type: "session" })

function withRole(pi: FakeExtensionAPI, role: string): FakeExtensionAPI {
  Object.defineProperty(pi, "sessionContext", { value: { role, task_id: "st_1" } })
  return pi
}

async function outcome(pi: FakeExtensionAPI, event: unknown, ctx: unknown): Promise<string> {
  try {
    await pi.dispatch("before_provider_request", event, ctx)
    return "sent"
  } catch (error) {
    return error instanceof Error ? `${error.name}: ${error.message}` : String(error)
  }
}

describe("delegated provider gate", () => {
  test("#given a spawned child on an engine that refuses #when the allowlist narrows between two requests #then the next request is refused", async () => {
    // given
    let allowedProviders: string[] = ["opencodex", "opengateway"]
    const pi = new FakeExtensionAPI()
    registerDelegatedProviderGate(pi, () => ({ task: { allowedProviders } }), REFUSES)
    expect(await outcome(pi, UNLISTED, CHILD)).toBe("sent")

    // when
    allowedProviders = ["opencodex"]
    const refused = await outcome(pi, UNLISTED, CHILD)

    // then
    expect(refused).toStartWith("ProviderRequestRefusedError: ")
    expect(refused).toContain("task.allowedProviders")
    expect(await outcome(pi, LISTED, CHILD)).toBe("sent")
    expect(await outcome(pi, UNLISTED, ROOT)).toBe("sent")
  })

  test("#given a running child and no allowlist #when task.allowedProviders turns on #then its next request is refused", async () => {
    // given
    let allowedProviders: string[] | undefined
    const pi = new FakeExtensionAPI()
    registerDelegatedProviderGate(pi, () => ({ task: { allowedProviders } }), REFUSES)
    expect(await outcome(pi, UNLISTED, CHILD)).toBe("sent")

    // when
    allowedProviders = ["opencodex"]

    // then
    expect(await outcome(pi, UNLISTED, CHILD)).toStartWith("ProviderRequestRefusedError: ")
  })

  test("#given a spawned child on an engine that cannot refuse #when any request goes out #then its turn is aborted and the engine refusal is thrown", async () => {
    // given
    const aborts: string[] = []
    const child = { ...CHILD, abort: (source?: string) => aborts.push(source ?? "") }
    const pi = new FakeExtensionAPI()
    registerDelegatedProviderGate(pi, () => ({ task: { allowedProviders: ["opencodex"] } }), CANNOT_REFUSE)

    // when
    const unlisted = await outcome(pi, UNLISTED, child)
    const listed = await outcome(pi, LISTED, child)

    // then
    expect(unlisted).toStartWith("DelegationRefusedEngineCannotEnforce: ")
    expect(listed).toStartWith("DelegationRefusedEngineCannotEnforce: ")
    expect(aborts).toEqual(["system", "system"])
    expect(await outcome(pi, UNLISTED, ROOT)).toBe("sent")
  })

  test.each(["child", "member"])(
    "#given a %s session whose header lost its ancestry #when an unlisted request goes out #then it is still refused",
    async (role) => {
      // given an engine too old to record spawnedBy: the header names no parent, but omo launched the session as a child
      const pi = withRole(new FakeExtensionAPI(), role)
      registerDelegatedProviderGate(pi, () => ({ task: { allowedProviders: ["opencodex"] } }), REFUSES)

      // when
      const refused = await outcome(pi, UNLISTED, ROOT)

      // then
      expect(refused).toStartWith("ProviderRequestRefusedError: ")
      expect(await outcome(pi, LISTED, ROOT)).toBe("sent")
    },
  )

  const compactionRows: {
    readonly engine: string
    readonly engineRefuses: () => boolean
    readonly allowedProviders: string[] | undefined
    readonly expected: unknown[]
  }[] = [
    {
      engine: "cannot refuse",
      engineRefuses: CANNOT_REFUSE,
      allowedProviders: ["opencodex"],
      expected: [{ cancel: true }],
    },
    { engine: "refuses", engineRefuses: REFUSES, allowedProviders: ["opencodex"], expected: [undefined] },
    { engine: "cannot refuse", engineRefuses: CANNOT_REFUSE, allowedProviders: undefined, expected: [undefined] },
  ]
  test.each(compactionRows)(
    "#given a child on an engine that $engine and allowlist $allowedProviders #when it compacts #then the hook answers $expected",
    async ({ engineRefuses, allowedProviders, expected }) => {
      // given
      const pi = new FakeExtensionAPI()
      registerDelegatedProviderGate(pi, () => ({ task: { allowedProviders } }), engineRefuses)

      // when
      const answers = await pi.dispatch("session_before_compact", { type: "session_before_compact" }, CHILD)

      // then
      expect(answers).toEqual(expected)
    },
  )

  test("#given a root session on an engine that cannot refuse #when it compacts #then compaction is left alone", async () => {
    // given
    const pi = new FakeExtensionAPI()
    registerDelegatedProviderGate(pi, () => ({ task: { allowedProviders: ["opencodex"] } }), CANNOT_REFUSE)

    // when
    const answers = await pi.dispatch("session_before_compact", { type: "session_before_compact" }, ROOT)

    // then
    expect(answers).toEqual([undefined])
  })

  test("#given a DAG child session, which skips the task engine #when its provider request goes out #then the task component's gate still refuses it", async () => {
    // given
    const cwd = projectWithAllowlist(["opencodex"])

    // when
    const pi = await registerDagChild(cwd)

    // then
    expect(await outcome(pi, UNLISTED, CHILD)).toStartWith("ProviderRequestRefusedError: ")
    expect(await outcome(pi, LISTED, CHILD)).toBe("sent")
  })

  test("#given a child request that warmed the planner's cached config #when omo.json narrows within that cache window #then the next request is refused", async () => {
    // given a frozen clock: every read below falls inside the planner config cache's window
    setSystemTime(new Date("2026-12-12T00:00:00.000Z"))
    const cwd = projectWithAllowlist(["opencodex", "opengateway"])
    const pi = await registerDagChild(cwd)
    expect(await outcome(pi, UNLISTED, CHILD)).toBe("sent")

    // when
    writeAllowlist(cwd, ["opencodex"])
    const refused = await outcome(pi, UNLISTED, CHILD)

    // then
    expect(refused).toStartWith("ProviderRequestRefusedError: ")
    expect(await outcome(pi, LISTED, CHILD)).toBe("sent")
  })
})
