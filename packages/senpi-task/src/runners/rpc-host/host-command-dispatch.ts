import { slashTextOptions } from "../message-text"
import type { HostSessionCommand } from "./session-client-contract"
import type { HostPromptDisposition, HostQueuedInputDisposition, HostRpcClient } from "./session-transport"

// The runner does not consume the host's input disposition, so a delivered command settles with no value.
const ignoreHostDisposition = (_disposition: HostPromptDisposition | HostQueuedInputDisposition): void => undefined

/** Issue one child command on the engine client that holds the child's session. */
export function dispatchHostCommand(
  client: HostRpcClient,
  routingId: string | undefined,
  command: HostSessionCommand,
): Promise<void> {
  switch (command.type) {
    case "prompt":
      return client
        .prompt(command.message, {
          ...(command.streamingBehavior === undefined ? {} : { streamingBehavior: command.streamingBehavior }),
          ...(command.streamingBehavior === "followUp" ? slashTextOptions(command.message) : undefined),
          ...(command.clientMessageId === undefined ? {} : { clientMessageId: command.clientMessageId }),
        })
        .then(ignoreHostDisposition)
    case "steer": {
      // A steer cannot be told to read `/text` as text; a prompt that steers can, and it starts or joins a run the same way.
      const asText = slashTextOptions(command.message)
      if (asText !== undefined)
        return client
          .prompt(command.message, { streamingBehavior: "steer", ...asText, clientMessageId: command.clientMessageId })
          .then(ignoreHostDisposition)
      return client
        .steer(command.message, undefined, { clientMessageId: command.clientMessageId, whenIdle: "start" })
        .then(ignoreHostDisposition)
    }
    case "followUp":
      return client
        .followUp(command.message, undefined, { clientMessageId: command.clientMessageId })
        .then(ignoreHostDisposition)
    case "abort":
      return client.abort()
    case "set_session_context":
      return client.setSessionContext(command.patch, routingId)
    case "set_scoped_models":
      return client.setScopedModels([...command.models])
    default:
      return unhandledCommand(command)
  }
}

function unhandledCommand(command: never): never {
  throw new Error(`unhandled host session command: ${JSON.stringify(command)}`)
}
