import { createComputerSdk, type FakeEngine, invalidArguments } from "@oh-my-opencode/omo-computer-sdk"

import { parseActions, parseCall } from "./arguments.ts"

const MiB = 1024 * 1024

function bytes(data: unknown): number {
  const json = JSON.stringify(data)
  if (json === undefined) invalidArguments("Expected JSON data")
  return Buffer.byteLength(json)
}

function checkInput(input: unknown) {
  if (bytes(input) > MiB) {
    throw Object.assign(new RangeError("Arguments exceed 1 MiB"), { code: "COMPUTER_ARGUMENTS_TOO_LARGE" })
  }
}

function checkResult<T extends { readonly value: unknown }>(result: T): T {
  if (bytes(result) > 8 * MiB) {
    const { value: _value, ...evidence } = result
    throw Object.assign(new RangeError("Result exceeds 8 MiB"), { code: "COMPUTER_RESULT_TOO_LARGE", ...evidence })
  }
  return result
}

/** Host bindings for the existing eval kernel. The host supplies IDs, never the caller. */
export function createComputerTools(engine: FakeEngine, options?: Parameters<typeof createComputerSdk>[1]) {
  const sdk = createComputerSdk(engine, options)
  return {
    async computer(toolCallId: string, input: unknown) {
      checkInput(input)
      return checkResult(await sdk.chain(toolCallId, parseCall(input)))
    },
    async computer_actions(toolCallId: string, input: unknown) {
      checkInput(input)
      const steps = parseActions(input)
      return checkResult(await sdk.batch(toolCallId, steps))
    },
  }
}
