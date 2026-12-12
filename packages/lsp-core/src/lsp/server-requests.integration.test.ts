import { dirname } from "node:path"
import { pathToFileURL } from "node:url"

import { afterEach, describe, expect, it } from "bun:test"

import {
  createWorkspaceEditTestHarness,
  type RecordedEvent,
  waitForEventCount,
} from "./workspace-apply-edit-test-support.js"

const harness = createWorkspaceEditTestHarness()

afterEach(async () => {
  await harness.cleanup()
})

/** Has the fixture server send one request to omo right after `initialized` and returns omo's recorded reply. */
async function replyTo(
  method: string,
  params: unknown,
): Promise<{ readonly reply: RecordedEvent | undefined; readonly workspace: string }> {
  const { events } = await harness.makeBareConnection({ serverRequestsOnInitialized: [{ method, params }] })
  const [reply] = await waitForEventCount(
    events,
    (event) => event.type === "clientResponse" && event.method === method,
    1,
  )
  return { reply, workspace: dirname(events) }
}

describe("LSP server-to-client requests (#16501)", () => {
  it("#given configuration items for unknown, known, nested and unscoped sections #when the server asks workspace/configuration #then each slot is the settings value at that path, null when absent, the whole settings when unscoped", async () => {
    const { reply } = await replyTo("workspace/configuration", {
      items: [
        { section: "csharp|code_style.formatting.indentation_and_spacing.tab_width" },
        { section: "json" },
        { section: "json.validate.enable" },
        { section: "json.format" },
        { scopeUri: "file:///workspace/source.ts" },
      ],
    })

    expect(reply?.error).toBeNull()
    expect(reply?.result).toEqual([
      null,
      { validate: { enable: true } },
      true,
      null,
      { json: { validate: { enable: true } } },
    ])
  })

  it("#given the client advertised workspaceFolders #when the server asks workspace/workspaceFolders #then it gets the folder sent at initialize", async () => {
    const { reply, workspace } = await replyTo("workspace/workspaceFolders", null)

    expect(reply?.error).toBeNull()
    expect(reply?.result).toEqual([{ uri: pathToFileURL(workspace).href, name: "workspace" }])
  })

  it.each([
    ["client/registerCapability", { registrations: [{ id: "watch", method: "workspace/didChangeWatchedFiles" }] }],
    ["client/unregisterCapability", { unregisterations: [{ id: "watch", method: "workspace/didChangeWatchedFiles" }] }],
    ["window/workDoneProgress/create", { token: "startup" }],
    ["window/showMessageRequest", { type: 3, message: "Restore packages?", actions: [{ title: "Yes" }] }],
  ])(
    "#given a %s request #when the server sends it #then omo answers null instead of an error",
    async (method, params) => {
      const { reply } = await replyTo(method, params)

      expect(reply?.error).toBeNull()
      expect(reply?.result).toBeNull()
    },
  )
})
