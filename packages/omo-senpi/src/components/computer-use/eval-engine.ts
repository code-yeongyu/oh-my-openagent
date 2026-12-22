import { once } from "node:events"

import {
  cancelled,
  type ChildEngine,
  EngineTransportError,
  InputLatch,
  launchEngine,
  type LaunchOptions,
  NOT_SENT,
} from "@oh-my-opencode/omo-computer-sdk"
import { createComputerTools, failedReceipt } from "@oh-my-opencode/omo-computer-tool"
import { type ComputerModel, usesCoordinateSafeImageSizing } from "@oh-my-opencode/senpi-desktop-tool"
import type { ComputerSettings } from "@oh-my-opencode/senpi-desktop-tool/registration"

/** What one binding call may return, less the bridge's own envelope: it refuses more, and the receipt with it. */
const MAX_RESULT_BYTES = 1024 * 1024 - 4096

/** The largest frame in whose pixels a model still aims well when a provider scales what it is shown. */
const COORDINATE_SAFE = { maxWidth: 1280, maxHeight: 896 } as const

/** How large a frame the model may be shown: the user's caps, and tighter ones for a model that needs them. */
function captureCaps(settings: ComputerSettings, model: ComputerModel | undefined) {
  const { maxWidth, maxHeight, screenshotMaxBytes: maxBytes } = settings
  if (!usesCoordinateSafeImageSizing(model)) return { maxWidth, maxHeight, maxBytes }
  return {
    maxWidth: Math.min(maxWidth, COORDINATE_SAFE.maxWidth),
    maxHeight: Math.min(maxHeight, COORDINATE_SAFE.maxHeight),
    maxBytes,
  }
}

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

/**
 * The desktop engine of the `computer` tool reads the same `computer.engine_path`, so the setting may name that one.
 * It is told by its handshake, before anything else is sent.
 */
function namingTheSetting(error: unknown, enginePath: string): unknown {
  if (!(error instanceof EngineTransportError) || error.code !== "COMPUTER_ENGINE_INCOMPATIBLE") return error
  return new EngineTransportError(
    error.code,
    `computer.engine_path in omo.json names ${enginePath}, which is no omo-computer-engine of this release. Name one that is.`,
    error.disposition,
    { cause: error },
  )
}

/** The safety choices of the user's settings. The stop chord comes from the engine's own consent file. */
function launchOptions(settings: ComputerSettings, command: string, signal: AbortSignal): LaunchOptions {
  return {
    command,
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
export function createComputerEvalRuntime(
  settings: ComputerSettings,
  /** The model of the session now. The user can change it between two calls. */
  model: () => ComputerModel | undefined,
  launch: typeof launchEngine = launchEngine,
) {
  let current: EvalSession | undefined
  let starting: Promise<EvalSession> | undefined
  let closing = new AbortController()
  // An engine that died with its answer is replaced; what has to be observed first is not.
  const latch = new InputLatch()

  async function start(signal: AbortSignal): Promise<EvalSession> {
    const { enginePath } = settings
    if (enginePath === undefined) throw new ComputerEngineUnavailable()
    const engine = await launch(launchOptions(settings, enginePath, signal)).catch((error: unknown) => {
      throw namingTheSetting(error, enginePath)
    })
    const tools = createComputerTools(engine, {
      maxResultBytes: MAX_RESULT_BYTES,
      latch,
      captureCaps: () => captureCaps(settings, model()),
    })
    const session = { engine, tools }
    current = session
    void engine.exited.then(() => {
      if (current === session) current = undefined
    })
    return session
  }

  async function session(signal: AbortSignal): Promise<EvalSession> {
    while (current === undefined) {
      if (signal.aborted) throw cancelled(signal, NOT_SENT)
      if (starting === undefined) {
        starting = start(signal).finally(() => {
          starting = undefined
        })
        return starting
      }
      // Another call owns this start. When it is given up, this one starts its own, unless it was given up as well.
      await Promise.race([starting.catch(() => undefined), once(signal, "abort")])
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
