import { InputUncertainError, type InputEffects } from "./input-effects"
import { isBusyChildRejection, type RpcStreamingBehavior } from "./rpc/delivery-semantics"

/** One queueing policy for identified inputs on either transport. A busy refusal is not an admission. */
export function createInputDelivery(input: {
  readonly effects: InputEffects
  readonly beginTurn: () => void
  readonly turnSettled: () => boolean
  readonly promptFailed: (error: unknown) => void
}) {
  // A caller's own id travels with the input; a busy refusal admitted nothing, so its fallback keeps it.
  const prompt = async (
    message: string,
    streamingBehavior: RpcStreamingBehavior,
    clientMessageId?: string,
  ): Promise<void> => {
    const identity = clientMessageId === undefined ? {} : { clientMessageId }
    try {
      await input.effects.send({ type: "prompt", message, streamingBehavior, ...identity })
    } catch (error) {
      if (streamingBehavior === "followUp" || !isBusyChildRejection(error)) throw error
      await input.effects.send({ type: "prompt", message, streamingBehavior: "followUp", ...identity })
    }
  }
  // A turn the child accepted, or was found at after a restart, runs until it settles, whatever becomes of later messages.
  let accepted = false
  return {
    prompt,
    foundAtWork: () => {
      accepted = true
    },
    async runPrompt(
      message: string,
      streamingBehavior: RpcStreamingBehavior = "steer",
      clientMessageId?: string,
    ): Promise<void> {
      const working = accepted && !input.turnSettled()
      input.beginTurn()
      try {
        await prompt(message, streamingBehavior, clientMessageId)
        accepted = true
      } catch (error) {
        // Refused by a child at work, the message is lost to its sender alone: the turn ends with the child's own outcome.
        if (!working && !(error instanceof InputUncertainError)) input.promptFailed(error)
        throw error
      }
    },
    async steer(message: string, clientMessageId?: string): Promise<void> {
      // Steering an idle session starts a new run. Once the turn settled, its outcome stays until that run's
      // agent_start, which is what tells the manager to reopen the finished record.
      if (!input.turnSettled()) input.beginTurn()
      try {
        await input.effects.send({
          type: "steer",
          message,
          ...(clientMessageId === undefined ? {} : { clientMessageId }),
        })
      } catch (error) {
        if (!isBusyChildRejection(error)) throw error
        await prompt(message, "followUp", clientMessageId)
      }
    },
  }
}
