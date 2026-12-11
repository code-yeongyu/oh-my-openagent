import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { FakeExtensionAPI } from "../../../test-support/fake-extension-api"
import type { ComponentContext } from "../../extension/types"
import { registerDelegatedProviderGate } from "./delegated-provider-gate"
import { createTaskComponent } from "./index"

// omo#10378: a task child that runs omo (its own process, a shared-host session, a DAG child, a team member) holds each
// provider request it sends to the task.allowedProviders read at that request. The parent link is the header's
// `spawnedBy`; the refusal carries the name senpi's runner rethrows instead of sending the request.

const tempRoots: string[] = []
afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const UNLISTED = { type: "before_provider_request", payload: {}, model: { provider: "opengateway", id: "glm-5.3" } }
const LISTED = { type: "before_provider_request", payload: {}, model: { provider: "opencodex", id: "glm-5.3" } }

function sessionWithHeader(header: Record<string, unknown>) {
  return { sessionManager: { getHeader: () => header } }
}
const CHILD = sessionWithHeader({
  type: "session",
  spawnedBy: { parentSessionId: "p", rootSessionId: "p", taskId: "t" },
})
const ROOT = sessionWithHeader({ type: "session" })

async function outcome(pi: FakeExtensionAPI, event: unknown, ctx: unknown): Promise<string> {
  try {
    await pi.dispatch("before_provider_request", event, ctx)
    return "sent"
  } catch (error) {
    return error instanceof Error ? `${error.name}: ${error.message}` : String(error)
  }
}

describe("delegated provider gate", () => {
  test("#given a spawned child #when the allowlist narrows between two requests #then the next request is refused", async () => {
    // given
    let allowedProviders: string[] = ["opencodex", "opengateway"]
    const pi = new FakeExtensionAPI()
    registerDelegatedProviderGate(pi, () => ({ task: { allowedProviders } }))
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

  test("#given a spawned child on an engine that cannot refuse #when an unlisted request goes out #then the child's turn is aborted", async () => {
    // given
    const aborts: string[] = []
    const child = { ...CHILD, abort: (source?: string) => aborts.push(source ?? "") }
    const pi = new FakeExtensionAPI()
    registerDelegatedProviderGate(pi, () => ({ task: { allowedProviders: ["opencodex"] } }))

    // when
    const refused = await outcome(pi, UNLISTED, child)

    // then
    expect(refused).toStartWith("ProviderRequestRefusedError: ")
    expect(aborts).toEqual(["system"])
  })

  test("#given a DAG child session, which skips the task engine #when its provider request goes out #then the task component's gate still refuses it", async () => {
    // given
    const cwd = mkdtempSync(join(tmpdir(), "omo-senpi-provider-gate-"))
    tempRoots.push(cwd)
    mkdirSync(join(cwd, ".omo"), { recursive: true })
    writeFileSync(join(cwd, ".omo", "omo.jsonc"), JSON.stringify({ task: { allowedProviders: ["opencodex"] } }))
    const pi = new FakeExtensionAPI()
    Object.defineProperty(pi, "sessionContext", { value: { role: "dag_child", task_id: "st_1", state_dir: cwd } })
    const ctx: ComponentContext = {
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      config: { getFlag: (name) => pi.getFlag(name) },
      getCapturedTools: () => [],
    }

    // when
    await createTaskComponent({ resolveCwd: () => cwd }).register(pi, ctx)

    // then
    expect(await outcome(pi, UNLISTED, CHILD)).toStartWith("ProviderRequestRefusedError: ")
    expect(await outcome(pi, LISTED, CHILD)).toBe("sent")
  })
})
