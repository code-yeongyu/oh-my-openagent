// `omo account` usage: the full text and each verb's own entry, the answer to `omo account --help` and `<verb> --help`.

const USAGE_HEAD = "usage: omo account <command> [options]"

const USAGE_ENTRIES: readonly { readonly verbs: readonly string[]; readonly text: string }[] = [
  {
    verbs: ["show"],
    text: `  show [--account <id>]                    print this machine's sign-in and sync state as JSON (never prints tokens)`,
  },
  {
    verbs: ["adopt"],
    text: `  adopt [--replace]                        read a credential JSON from stdin and save it to this machine's store`,
  },
  {
    verbs: ["token"],
    text: `  token                                    print the current access token as JSON (refreshes when expired; sensitive)`,
  },
  {
    verbs: ["export"],
    text: `  export                                   print the stored credential JSON on stdout (contains tokens and keys; sensitive)`,
  },
  {
    verbs: ["forget"],
    text: `  forget [--device <id>]                   remove this machine's stored sign-in and retire its sync pin`,
  },
  {
    verbs: ["devices"],
    text: `  devices                                  list live devices on this account as JSON
  devices revoke <id>                      sign out another device on this account by id, name, or unique prefix`,
  },
  {
    verbs: ["devices revoke"],
    text: `  devices revoke <id>                      sign out another device on this account by id, name, or unique prefix`,
  },
  {
    verbs: ["sign-in"],
    text: `  sign-in [--stdin|--check]                drive sign-in as JSON lines (--stdin reads one JSON options line; --check probes routes)`,
  },
  {
    verbs: ["retire-sync"],
    text: `  retire-sync --account <id>               retire this machine's memory-sync pin for an account`,
  },
  {
    verbs: ["store"],
    text: `  store status|enable|disable [--discard]  inspect or switch OmO's dedicated keychain store (macOS)`,
  },
]

const OVERVIEW_ENTRIES = USAGE_ENTRIES.filter((entry) => !entry.verbs[0]?.includes(" "))

const ACCOUNT_USAGE = [USAGE_HEAD, ...OVERVIEW_ENTRIES.map((entry) => entry.text)].join("\n")

const isHelpFlag = (arg: string | undefined): boolean => arg === "--help" || arg === "-h"

const KNOWN_VERBS = new Set(OVERVIEW_ENTRIES.flatMap((entry) => entry.verbs))

function verbUsage(verb: string, subverb?: string): string {
  if (verb === "devices" && subverb === "revoke") {
    const revoke = USAGE_ENTRIES.find((entry) => entry.verbs.includes("devices revoke"))
    if (revoke !== undefined) return `${USAGE_HEAD}\n${revoke.text}`
  }
  const entry = OVERVIEW_ENTRIES.find((candidate) => candidate.verbs.includes(verb))
  return entry === undefined ? ACCOUNT_USAGE : `${USAGE_HEAD}\n${entry.text}`
}

/**
 * Answer `--help` / `-h` for `omo account` and every known `omo account` subcommand before any store, stdin, or
 * network access. Returns `undefined` when `args` is not a help request.
 */
export function accountHelp(args: readonly string[]): string | undefined {
  const [first, ...rest] = args
  if (isHelpFlag(first)) return ACCOUNT_USAGE
  if (first === undefined || !KNOWN_VERBS.has(first)) return undefined
  const terminator = rest.indexOf("--")
  const options = terminator === -1 ? rest : rest.slice(0, terminator)
  if (!options.some(isHelpFlag)) return undefined
  return verbUsage(first, options[0])
}
