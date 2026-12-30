import { loadThreadClientSidecar } from "../refusal-texts"
import type * as SetModel from "./set-model"

/** thread_set_model's body (`set-model.ts`), loaded with the thread client sidecar; a failed load answers the fixed code. */
export async function setModelOn(
  ...args: Parameters<typeof SetModel.setModelOn>
): ReturnType<typeof SetModel.setModelOn> {
  const runtime = await loadThreadClientSidecar<Pick<typeof SetModel, "setModelOn">>()
  return await runtime.setModelOn(...args)
}
