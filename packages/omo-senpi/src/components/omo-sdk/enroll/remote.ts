// The closed set of programs enroll runs on a target. Each command is built here; nothing a caller passes becomes shell
// text except the API origin, a validated plain origin quoted as one word, and paths enroll itself made on the target.
export type RemoteProgram =
  | { readonly kind: "preflight" }
  | { readonly kind: "install" }
  | { readonly kind: "account_show"; readonly origin: string }
  | { readonly kind: "sign_in_check"; readonly origin: string }
  | { readonly kind: "sign_in_stdin"; readonly origin: string }
  | { readonly kind: "service_status"; readonly origin: string }
  | { readonly kind: "work_dir" }
  | { readonly kind: "sign_in"; readonly origin: string; readonly dir: string }
  | { readonly kind: "sign_in_poll"; readonly dir: string }
  | { readonly kind: "clean_up"; readonly dir: string }

/** The one install line of the README. */
export const INSTALL_LINE = "curl -fsSL https://get.omo.dev/install.sh | bash"

const OMO = 'PATH="$HOME/.local/bin:$PATH" omo'

export const shellWord = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`

const originWord = (origin: string): string => {
  if (!/^https:\/\/[A-Za-z0-9.-]+(:\d+)?$|^http:\/\/127\.0\.0\.1:\d+$/.test(origin))
    throw new Error("the API origin is not a plain origin")
  return shellWord(origin)
}

// A work dir enroll made with mktemp: only that shape is ever put into a command.
const dirWord = (dir: string): string => {
  if (!/^\/[A-Za-z0-9._/-]+\/omo-enroll\.[A-Za-z0-9]+$/.test(dir)) throw new Error("not an enroll work dir")
  return shellWord(dir)
}

/** What service_status prints after the status: whether a background `omo remote enable` runs on the target. */
const ENABLING = "omo-enroll:enabling"
export const ENABLE_IDLE = "omo-enroll:enable-idle"
const ENABLE_UNKNOWN = "omo-enroll:enable-unknown"

/** The line the poll prints once the sign-in process has ended; the verb itself prints JSON objects only. */
export const SIGN_IN_EXITED = "omo-enroll:exited"

export function remoteCommand(program: RemoteProgram): string {
  switch (program.kind) {
    case "preflight":
      return [
        "uname -s",
        "uname -m",
        `if ${OMO} --version >/dev/null 2>&1; then echo omo:present; else echo omo:absent; fi`,
        'if command -v loginctl >/dev/null 2>&1; then loginctl show-user "$(id -un)" -p Linger 2>/dev/null || echo Linger=unknown; else echo Linger=unknown; fi',
      ].join("; ")
    case "install":
      return INSTALL_LINE
    case "account_show":
      return `OMO_SERVICE_API_URL=${originWord(program.origin)} ${OMO} account show`
    case "sign_in_check":
      return `OMO_SERVICE_API_URL=${originWord(program.origin)} ${OMO} account sign-in --check`
    case "sign_in_stdin":
      // The invite route's steps: their options, the invite among them, arrive on the command's stdin, never in argv.
      return `OMO_SERVICE_API_URL=${originWord(program.origin)} ${OMO} account sign-in --stdin 2>/dev/null`
    case "service_status":
      // The target's device service as `omo remote status --json` reads it, then whether a background
      // `omo remote enable` is still running (the bracket keeps pgrep from matching its own command line).
      return [
        `OMO_SERVICE_API_URL=${originWord(program.origin)} ${OMO} remote status --json 2>/dev/null`,
        `if ! command -v pgrep >/dev/null 2>&1; then echo ${ENABLE_UNKNOWN}; elif pgrep -f '[r]emote enable' >/dev/null 2>&1; then echo ${ENABLING}; else echo ${ENABLE_IDLE}; fi`,
      ].join("; ")
    case "work_dir":
      return 'umask 077 && d=$(mktemp -d "${TMPDIR:-/tmp}/omo-enroll.XXXXXXXX") && : > "$d/events.jsonl" && echo "$d"'
    case "sign_in": {
      const dir = dirWord(program.dir)
      // The options arrive in a file the caller wrote through stdin, never on the command line; the pid lets enroll
      // stop the sign-in on abort, and the exit file says it ended even when it printed no answer.
      return `cd ${dir} && umask 077 && { OMO_SERVICE_API_URL=${originWord(program.origin)} ${OMO} account sign-in --stdin < options.json > events.jsonl 2>/dev/null & echo $! > pid; wait $!; echo $? > exit; }`
    }
    case "sign_in_poll": {
      const dir = dirWord(program.dir)
      return `cat ${dir}/events.jsonl; if [ -f ${dir}/exit ]; then echo ${SIGN_IN_EXITED}; fi`
    }
    case "clean_up": {
      const dir = dirWord(program.dir)
      return `if [ ! -f ${dir}/exit ]; then kill "$(cat ${dir}/pid 2>/dev/null)" 2>/dev/null; fi; rm -rf -- ${dir}`
    }
  }
}

/** Writes the sign-in options into the work dir from stdin, so the device name never reaches argv. */
export const writeOptionsCommand = (dir: string): string => `umask 077 && cat > ${dirWord(dir)}/options.json`
