import { THREAD_CLIENT_UNAVAILABLE } from "../errors"
import type * as SetModel from "./set-model"

// The sidecar is named by its import-map alias in a non-literal import, as refusal-texts.ts loads the refusal templates
// (#15812): each package maps the alias to the file it ships, and no bundle inlines the sidecar through this module.
const SIDECAR = "#omo-thread-client-runtime"
const importSidecar: (specifier: string) => Promise<Pick<typeof SetModel, "setModelOn">> = (specifier) =>
  import(specifier)

/** thread_set_model's body (`set-model.ts`), loaded with the thread client sidecar; a failed load answers the fixed code. */
export async function setModelOn(
  ...args: Parameters<typeof SetModel.setModelOn>
): ReturnType<typeof SetModel.setModelOn> {
  const runtime = await importSidecar(SIDECAR).catch(() => {
    throw new Error(THREAD_CLIENT_UNAVAILABLE)
  })
  return await runtime.setModelOn(...args)
}
