import { lstatSync } from "node:fs"
import { accountHome, ownOmoHome } from "../account-home"
import { userInfo } from "node:os"
import { join } from "node:path"
import type { HelperReply } from "./client"

/**
 * OmO's own keychain for a Mac whose login keychain stays locked (#13116, opt-in, design r2). The helper owns the files;
 * this side only reads whether the store is active, from the same password-database home the helper uses.
 */
const DEDICATED_STORE_DIRECTORY = join("Library", "Application Support", "OmO", "credential-keychain")

/** `unreadable`: the folder or its marker exists but cannot be checked (#17315); it is OmO's keychain, refused by name. */
export type DedicatedStoreState = "absent" | "inactive" | "active" | "unreadable"

export const dedicatedStoreRoot = (home: string = userInfo().homedir): string => join(home, DEDICATED_STORE_DIRECTORY)

// Only ENOENT permits the login keychain: the folder is absent or the active marker is missing. Any other error
// checking either path leaves ownership uncertain, so refuse the operation (#17315).
export function dedicatedStoreState(home?: string): DedicatedStoreState {
  const root = dedicatedStoreRoot(home)
  let missing: DedicatedStoreState = "absent"
  try {
    lstatSync(root)
    missing = "inactive"
    lstatSync(join(root, "active"))
    return "active"
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "ENOENT" ? missing : "unreadable"
  }
}

/** The keychain as the sign-in of this process sees it: an omo home other than the default one never uses OmO's own (#12978). */
export const signInKeychainState = (): DedicatedStoreState =>
  ownOmoHome(accountHome()) === undefined ? dedicatedStoreState() : "absent"

const folderRefusal = (reason: string): string =>
  `OmO's own keychain at ${dedicatedStoreRoot()} ${reason}. omo never repairs it or falls back to the login keychain. Check ownership and restore owner-only permissions (chmod 700 on the folder, 600 on files).`

/** What an unreadable store says on every account surface: the folder, the fix, and that nothing falls back. */
export const dedicatedStoreUnreadable = (): string =>
  `${folderRefusal("cannot be read; sign-in status is unknown and nothing was changed")} Retry. If still damaged, run omo account store disable --discard and sign in again.`

const REFUSAL_MESSAGES: Readonly<Record<string, string>> = {
  "store-required":
    "OmO's own keychain was turned on while this command was running. Run the command again; if this keeps happening, update omo and the OmO desktop app.",
  "store-inactive": "OmO's own keychain was turned off while omo was using it. Run the command again.",
  home: "OmO's own keychain is used only when HOME is the home directory the user database lists for your account. Run omo without changing HOME, or check that your account has a home directory.",
  active: "OmO's own keychain is still active. Run omo account store disable first.",
  "not-empty":
    "OmO's own keychain still holds a sign-in. Run omo account store disable to move it back, or omo logout first.",
}

/**
 * A refusal from the dedicated store, or an older helper refusing the store field (it predates #13116), as the one
 * sentence the user acts on; null for any other reply.
 */
export function dedicatedStoreRefusal(reply: HelperReply): string | null {
  if (reply.error === "refused" && reply.reason === "unknown-key")
    return "OmO's keychain helper on this Mac is older than this omo and cannot use OmO's own keychain. Update omo, then try again."
  if (reply.error !== "store-refused") return null
  const known = reply.reason === undefined ? undefined : REFUSAL_MESSAGES[reply.reason]
  return known ?? folderRefusal(`was refused (${reply.reason ?? "unknown"})`)
}
