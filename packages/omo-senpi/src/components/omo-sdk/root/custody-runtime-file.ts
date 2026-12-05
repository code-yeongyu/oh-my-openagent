import type { OmoFailure } from "../contract"
import type { UnexpectedPort } from "../unexpected-port"
import { type RuntimeFileExports, type RuntimeFileLoaders, runtimeFileAccess } from "./runtime-file"

export type CustodyRuntime = Pick<RuntimeFileExports["custody"], "custodyHandOver">

function checkCustody(file: Readonly<Record<string, unknown>>): CustodyRuntime | string {
  if (typeof file["custodyHandOver"] !== "function") return "it has no custodyHandOver function"
  return file as unknown as CustodyRuntime
}

/** Loads the custody runtime file once per root, on the first hand-over the boundary admits. */
export const custodyRuntime = (
  load: RuntimeFileLoaders["loadCustodyRuntime"],
  onUnexpected: UnexpectedPort | undefined,
): (() => Promise<CustodyRuntime | OmoFailure>) =>
  runtimeFileAccess(
    "custody",
    "custody",
    load ?? (() => import("#omo-sdk-custody-runtime")),
    checkCustody,
    onUnexpected,
  )[0]
