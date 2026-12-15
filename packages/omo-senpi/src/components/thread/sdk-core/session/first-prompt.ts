import type { ThreadCreateInput, ThreadToolResult } from "../../contracts"
import { failure } from "../../tools/internals"

export type FirstPromptFields = { readonly expected_turn_id?: string; readonly summary?: string }
export type SdkCreateRequest = ThreadCreateInput | import("../../../omo-sdk/contract").RootCallInput<"threads.create">

/** The SDK first-message object selects the same create/send body as the tool's string. Keep its original value for the receipt hash. */
export function prepareCreate(
  input: SdkCreateRequest,
):
  | { value: ThreadCreateInput; first?: FirstPromptFields; receiptInput?: SdkCreateRequest }
  | { failure: ThreadToolResult } {
  const { prompt, ...rest } = input
  if (typeof prompt !== "object") return { value: prompt === undefined ? rest : { ...rest, prompt } }
  if (prompt.author !== undefined)
    return { failure: failure("invalid_arguments", "author is a connector's field.", "Send without author.") }
  if (prompt.delivery !== undefined && input.delivery !== undefined && input.delivery !== prompt.delivery)
    return {
      failure: failure(
        "invalid_arguments",
        "The first prompt and the create name different delivery modes.",
        "Pass the delivery mode once, in the first prompt.",
      ),
    }
  const delivery = prompt.delivery ?? input.delivery
  return {
    value: { ...rest, prompt: prompt.message, ...(delivery === undefined ? {} : { delivery }) },
    first: {
      ...(prompt.expected_turn_id === undefined ? {} : { expected_turn_id: prompt.expected_turn_id }),
      ...(prompt.summary === undefined ? {} : { summary: prompt.summary }),
    },
    receiptInput: input,
  }
}
