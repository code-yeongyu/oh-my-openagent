import type { OmoFailure } from "../contract"
import type { UnexpectedPort } from "../unexpected-port"
import { type RuntimeFileExports, type RuntimeFileLoaders, runtimeFileAccess } from "./runtime-file"

// The account calls' bodies (account-members.ts over the account core's calls), whoami's body, the custody log and B4's
// decision are their own lazily loaded runtime file (design amendment 36), so the root keeps only their declarations and
// this loader; the file loads on the first account call, custody record or session replace that needs it.

export type AccountRuntime = Pick<
  RuntimeFileExports["account"],
  "accountMembers" | "accountWhoami" | "openCustodyLog" | "replaceFromSessionExpectation"
>

function checkAccount(file: Readonly<Record<string, unknown>>): AccountRuntime | string {
  for (const name of ["accountMembers", "accountWhoami", "openCustodyLog", "replaceFromSessionExpectation"])
    if (typeof file[name] !== "function") return `it has no ${name} function`
  return file as unknown as AccountRuntime
}

/** Loads the account runtime file once per root; a file that cannot load or does not match answers the loader's refusal. */
export const accountRuntime = (
  load: RuntimeFileLoaders["loadAccountRuntime"],
  onUnexpected: UnexpectedPort | undefined,
): (() => Promise<AccountRuntime | OmoFailure>) =>
  runtimeFileAccess(
    "account",
    "account",
    load ?? (() => import("#omo-sdk-account-runtime")),
    checkAccount,
    onUnexpected,
  )[0]
