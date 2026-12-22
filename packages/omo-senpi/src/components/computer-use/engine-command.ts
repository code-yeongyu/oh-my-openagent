import {
  type ComputerEngineLocatorOptions,
  locateComputerEngine,
  refuseSystem,
} from "@oh-my-opencode/omo-computer-engine"

class ComputerEngineUnavailable extends Error {
  readonly code = "COMPUTER_ENGINE_UNAVAILABLE"

  constructor(message: string) {
    super(message)
    this.name = "ComputerEngineUnavailable"
  }
}

/**
 * The engine to start: the one the user named in `computer.engine_path`, else the installed package's. What could only
 * fail later is refused here by name: a macOS too old for the helpers, or a package that lacks one of them.
 */
export function engineCommand(enginePath: string | undefined, options: ComputerEngineLocatorOptions = {}): string {
  const tooOld = refuseSystem(options)
  if (tooOld !== undefined) throw new ComputerEngineUnavailable(tooOld.message)
  if (enginePath !== undefined) return enginePath
  const located = locateComputerEngine(options)
  if ("refusal" in located) throw new ComputerEngineUnavailable(located.refusal.message)
  return located.path
}
