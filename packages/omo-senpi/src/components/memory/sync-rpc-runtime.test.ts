import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { phraseGateFrom } from "./sync-phrase-gate"
import { createSyncRpcRuntime } from "./sync-rpc-runtime"
import { owner } from "./sync-rpc-test-support"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

// #14472: a desktop engine whose memory-sync selection is unavailable answered `no_account` and logged
// `legacy_source`, so a field report pointed at the account instead of the channel. Each reason is a code.
const REASONS = ["private_channel_unavailable", "port_absent", "selection_failed", "host_bootstrap_absent"] as const

test.each(REASONS)(
  "#given the desktop selection is unavailable (%s) #when status is read #then it names that reason",
  async (reason) => {
    const root = mkdtempSync(join(tmpdir(), "omo-sync-rpc-runtime-"))
    roots.push(root)
    const warnings: { message: string; fields: Record<string, unknown> }[] = []
    const logger = { error: () => undefined }
    const runtime = createSyncRpcRuntime(
      {
        rpc: { handle: () => undefined },
        source: async () => ({ kind: "unavailable", reason }),
        memoryRoot: root,
        pinDir: join(root, "pins"),
        signal: new AbortController().signal,
        syncStatus: async () => ({ state: "paused" }),
        logger,
        warn: (message, fields) => warnings.push({ message, fields }),
      },
      phraseGateFrom(logger),
    )
    expect(await runtime.dispatch("status", {}, owner("a").context)).toMatchObject({
      kind: "unavailable",
      code: reason,
    })
    expect(warnings.map((warning) => warning.fields.code)).toEqual([reason])
  },
)
