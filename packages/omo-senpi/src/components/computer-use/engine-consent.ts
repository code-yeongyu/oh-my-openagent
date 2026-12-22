import type { ComponentLogger } from "../../extension/types"
import { type ConsentDecisions, type ConsentHandover, ConsentStillStands, type handOverConsent } from "./consent-file"

/** The user's decisions as one engine process reads them, from before its launch until it is gone. */
export class EngineConsent {
  readonly #file: ConsentHandover
  readonly #log: Pick<ComponentLogger, "warn">
  /** What the file says, or `undefined` when the last write failed. */
  #told: string | undefined
  #telling: Promise<boolean> = Promise.resolve(true)

  private constructor(file: ConsentHandover, told: string, log: Pick<ComponentLogger, "warn">) {
    this.#file = file
    this.#told = told
    this.#log = log
  }

  static async handOver(
    decisions: ConsentDecisions,
    write: typeof handOverConsent,
    log: Pick<ComponentLogger, "warn">,
  ): Promise<EngineConsent> {
    const file = await write(decisions)
    if (file.failure !== undefined) {
      log.warn("Computer use could not pass the user's permissions to its engine, which then only reads.", file.failure)
    }
    return new EngineConsent(file, JSON.stringify(decisions), log)
  }

  /** The process's own environment with this file, and never the file of an engine around this process. */
  get env(): NodeJS.ProcessEnv {
    const { OMO_COMPUTER_CONSENT_FILE: _file, OMO_COMPUTER_CONSENT_KEY: _key, ...own } = process.env
    return { ...own, ...this.#file.env }
  }

  /**
   * Resolves once the engine can read `decisions`, or reads that nothing is allowed because they could not be written.
   * `false` says that it still reads what was allowed before: the engine has to end.
   */
  follow(decisions: ConsentDecisions): Promise<boolean> {
    const next = JSON.stringify(decisions)
    if (next !== this.#told) {
      this.#told = next
      this.#telling = this.#file.update(decisions).then(
        () => true,
        (error: unknown) => {
          if (this.#told === next) this.#told = undefined
          const stands = error instanceof ConsentStillStands
          this.#log.warn(
            stands
              ? "Computer use could not take back permissions from its engine and ends it."
              : "Computer use could not pass on changed permissions. Its engine only reads until it can.",
            error,
          )
          return !stands
        },
      )
    }
    return this.#telling
  }

  async remove(): Promise<void> {
    await this.#file.remove().catch((error: unknown) => {
      this.#log.warn("Computer use could not remove the permissions file of an engine that has ended.", error)
    })
  }
}
