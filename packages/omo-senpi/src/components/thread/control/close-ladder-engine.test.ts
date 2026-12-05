import { describe, expect, test } from "bun:test"
import type { JsonObject } from "../remote/ports"
import { closeLadder, type LadderSend } from "./close-ladder"
import { controlRefusalOf, refuse } from "./port"

// What a close answers when the engine holding the thread is a terminal, or older than the close it is asked for: a
// terminal closes only gracefully (omo#14478, omo#15148), and an engine without the close names its version and the
// first one that has it (omo#14446). Each engine below answers as senpi's does.

type Engine = {
  readonly protocol: JsonObject
  /** The engine's answer to an unload; absent: it takes no unload_session at all and its device refuses the record. */
  readonly unload?: (rpc: JsonObject) => JsonObject
}

/** How the relay leg throws a record the holder's device refused (`outcome.ts` `outcomeFailure`). */
const deviceRefused = () =>
  refuse("unsupported", "Device b refused the command (unsupported).", "Update omo on that device.", {
    device: "b",
    reason: "unsupported",
  })

function engine(script: Engine): { readonly send: LadderSend; readonly sent: JsonObject[] } {
  const sent: JsonObject[] = []
  const send: LadderSend = async (rpc) => {
    sent.push(rpc)
    if (rpc["type"] === "get_protocol_info") return { kind: "ok", data: script.protocol }
    if (rpc["type"] === "unload_session" && script.unload !== undefined) return { kind: "ok", data: script.unload(rpc) }
    throw deviceRefused()
  }
  return { send, sent }
}

// senpi session-control-commands.ts `get_protocol_info` and session-control-close.ts on a current terminal.
const CURRENT_TERMINAL: Engine = {
  protocol: {
    endpoint_kind: "tui",
    mode: "tui",
    engineVersion: "2026.11.29-2",
    capabilities: ["tui_control", "session_status", "unload_graceful"],
    commands: ["get_protocol_info", "get_state", "unload_session"],
  },
  unload: (rpc) =>
    rpc["graceful"] === true
      ? { outcome: "unloaded" }
      : {
          outcome: "refused",
          reason: "unsupported",
          detail: "a terminal's own session closes only with graceful: true, and its terminal then exits",
        },
}

// A terminal from before graceful close: its control endpoint lists no unload_session and answers it unsupported.
const PRE_CLOSE_TERMINAL: Engine = {
  protocol: { endpoint_kind: "tui", engineVersion: "2026.11.5-1", capabilities: ["tui_control", "session_status"] },
}

// A host from before graceful close (senpi 2026.11.5-1): it closes, but never gracefully.
const PRE_GRACEFUL_HOST: Engine = {
  protocol: { serverVersion: "2026.11.5-1", capabilities: ["unload_session", "unload_refuse_deliveries"] },
  unload: () => ({ outcome: "unloaded" }),
}

async function refusalOf(run: () => Promise<unknown>) {
  try {
    await run()
  } catch (error) {
    const refusal = controlRefusalOf(error)
    if (refusal === undefined) throw error
    return refusal
  }
  throw new Error("the close was not refused")
}

describe("closeLadder on a terminal or an older engine", () => {
  test("#given a current terminal #when its thread closes without graceful #then it is refused with the graceful retry, not the update advice its refused close_session carries", async () => {
    const { send } = engine(CURRENT_TERMINAL)

    const refusal = await refusalOf(() => closeLadder("s1", send))

    expect(refusal).toMatchObject({ code: "unsupported", details: { retry_with: { graceful: true } } })
    expect(refusal.next_action).toContain("graceful: true")
    expect(refusal.next_action).not.toContain("Update omo")
  })

  test("#given a current terminal #when its thread closes with force #then the same graceful retry answers", async () => {
    const { send } = engine(CURRENT_TERMINAL)

    const refusal = await refusalOf(() => closeLadder("s1", send, { force: true }))

    expect(refusal).toMatchObject({ code: "unsupported", details: { retry_with: { graceful: true } } })
  })

  test("#given a current terminal #when its thread closes gracefully #then it closes", async () => {
    const { send } = engine(CURRENT_TERMINAL)

    expect(await closeLadder("s1", send, { graceful: true })).toMatchObject({ outcome: "closed" })
  })

  test("#given a terminal from before graceful close #when its thread closes #then it is refused engine_too_old naming its version and the first that closes a terminal", async () => {
    const { send } = engine(PRE_CLOSE_TERMINAL)

    const refusal = await refusalOf(() => closeLadder("s1", send))

    expect(refusal).toMatchObject({
      code: "unsupported",
      details: {
        reason: "engine_too_old",
        capability: "unload_graceful",
        engine_version: "2026.11.5-1",
        minimum_engine_version: "2026.11.19-4",
      },
    })
    expect(refusal.message).toContain("2026.11.5-1")
    // No close of a terminal stops it without the terminal's own graceful close: force cannot help.
    expect(refusal.next_action).not.toContain("force: true")
  })

  test("#given a terminal from before graceful close #when its thread closes gracefully #then it is refused engine_too_old the same way", async () => {
    const { send, sent } = engine(PRE_CLOSE_TERMINAL)

    const refusal = await refusalOf(() => closeLadder("s1", send, { graceful: true }))

    expect(refusal).toMatchObject({
      code: "unsupported",
      details: { reason: "engine_too_old", engine_version: "2026.11.5-1", minimum_engine_version: "2026.11.19-4" },
    })
    expect(refusal.next_action).not.toContain("force: true")
    expect(sent.map((rpc) => rpc["type"])).toEqual(["get_protocol_info"])
  })

  test("#given a host from before graceful close #when its thread closes gracefully #then it is refused engine_too_old naming both versions, and force still closes it", async () => {
    const { send, sent } = engine(PRE_GRACEFUL_HOST)

    const refusal = await refusalOf(() => closeLadder("s1", send, { graceful: true }))

    expect(refusal).toMatchObject({
      code: "unsupported",
      details: {
        reason: "engine_too_old",
        capability: "unload_graceful",
        engine_version: "2026.11.5-1",
        minimum_engine_version: "2026.11.19-4",
      },
    })
    expect(refusal.next_action).toContain("force: true")
    expect(sent.map((rpc) => rpc["type"])).toEqual(["get_protocol_info"])
    expect(await closeLadder("s1", send, { force: true })).toMatchObject({ outcome: "closed" })
  })

  test("#given a host whose device refuses the unload and whose engine is no terminal #when its thread closes #then the device's own refusal stands", async () => {
    const { send } = engine({ protocol: { capabilities: [] } })

    const refusal = await refusalOf(() => closeLadder("s1", send))

    expect(refusal).toMatchObject({ code: "unsupported", details: { device: "b", reason: "unsupported" } })
  })
})
