import { type ChildEngine, InputLatch, launchEngine, type LaunchOptions } from "@oh-my-opencode/omo-computer-sdk"
import { createComputerTools, failedReceipt } from "@oh-my-opencode/omo-computer-tool"
import type { ComputerSettings } from "@oh-my-opencode/senpi-desktop-tool/registration"

/** What one binding call may return, less the bridge's own envelope: it refuses more, and the receipt with it. */
const MAX_RESULT_BYTES = 1024 * 1024 - 4096

interface EvalSession {
  readonly engine: ChildEngine
  readonly tools: ReturnType<typeof createComputerTools>
}

class ComputerEngineUnavailable extends Error {
  readonly code = "COMPUTER_ENGINE_UNAVAILABLE"

  constructor() {
    super("No omo-computer-engine is configured. Set computer.engine_path in omo.json.")
    this.name = "ComputerEngineUnavailable"
  }
}

/** The safety choices of the user's settings. The stop chord comes from the engine's own consent file. */
function launchOptions(settings: ComputerSettings, signal: AbortSignal): LaunchOptions {
  if (settings.enginePath === undefined) throw new ComputerEngineUnavailable()
  return {
    command: settings.enginePath,
    session: {
      showCursor: settings.showCursor,
      allowHostRelayOnlyStop: settings.allowHostRelayOnlyStop,
      intervention: settings.intervention,
      macosKeyPriming: settings.macosKeyPriming,
      trace: settings.trace,
    },
    stopPath: {},
    signal,
  }
}

/**
 * The computer of one Senpi session: at most one engine process, started by the first call that needs it. A call that
 * is cancelled while it starts the engine takes the process with it.
 */
export function createComputerEvalRuntime(settings: ComputerSettings, launch: typeof launchEngine = launchEngine) {
  let current: EvalSession | undefined
  let starting: Promise<EvalSession> | undefined
  let closing = new AbortController()
  // An engine that died with its answer is replaced; what has to be observed first is not.
  const latch = new InputLatch()

  async function start(signal: AbortSignal): Promise<EvalSession> {
    const engine = await launch(launchOptions(settings, signal))
    const session = {
      engine,
      tools: createComputerTools(engine, { maxResultBytes: MAX_RESULT_BYTES, latch }),
    }
    current = session
    void engine.exited.then(() => {
      if (current === session) current = undefined
    })
    return session
  }

  async function session(signal: AbortSignal): Promise<EvalSession> {
    while (current === undefined) {
      if (starting === undefined) {
        starting = start(signal).finally(() => {
          starting = undefined
        })
        return starting
      }
      // Another call owns this start. When it is given up, this one starts its own.
      await starting.catch(() => undefined)
    }
    return current
  }

  return {
    /** Always answers with a receipt; what a kernel error would lose is in it. */
    async dispatch(toolCallId: string, input: unknown, cell: AbortSignal): Promise<unknown> {
      const signal = AbortSignal.any([cell, closing.signal])
      try {
        return await (await session(signal)).tools.dispatch(toolCallId, input, signal)
      } catch (error) {
        return failedReceipt(error)
      }
    },
    contextCompacted: () => current?.tools.contextCompacted(),
    dropApps: () => current?.tools.dropApps(),
    enginePid: () => current?.engine.pid,
    /** Cancels what runs, then ends the engine. The next call starts another. */
    async close(): Promise<void> {
      closing.abort(new Error("Computer use was turned off"))
      closing = new AbortController()
      await starting?.catch(() => undefined)
      await current?.engine.close()
    },
  }
}

export type ComputerEvalRuntime = ReturnType<typeof createComputerEvalRuntime>
