import type * as ThreadsRuntimeEntry from "../../thread/sdk-core/runtime-entry"
import type * as AccountRuntimeEntry from "../account/runtime-entry"
import type * as ConfigRuntimeEntry from "../config/runtime-entry"
import type * as CustodyRuntimeEntry from "../custody/runtime-entry"
import type * as EngineRuntimeEntry from "../engine/runtime-entry"
import type * as EnrollRuntimeEntry from "../enroll/runtime-entry"
import type { InProcessSignIn } from "./account-sign-in"
import type { OmoFailure } from "../contract"
import { OMO_CODE_REGISTRY } from "../contract/codes"
import { RUNTIME_STAMP } from "../runtime-stamp"
import { reportUnexpected, type UnexpectedPort, withUnexpectedLog } from "../unexpected-port"

// The SDK root's lazily loaded runtime files at their boundary (slice P1c, #15031), one loader for every file the root
// loads on first use: the import and its cache, this build's stamp, the guarded read of the file's exports and the two
// typed refusals. A file's own checks and what the root builds from it stay with the file's caller.

/** What each lazily loaded runtime file exports, by its row name in plugin/scripts/runtime-files.mjs. */
export type RuntimeFileExports = {
  readonly threads: Pick<
    typeof ThreadsRuntimeEntry,
    "RUNTIME_STAMP" | "createThreadCore" | "fail" | "threadToolParamSchemas"
  >
  readonly config: Pick<
    typeof ConfigRuntimeEntry,
    | "RUNTIME_STAMP"
    | "configStatus"
    | "explainConfig"
    | "checkPolicy"
    | "readModelSwaps"
    | "sessionFileFor"
    | "installedEngineVersion"
    | "editConfig"
    | "revertConfig"
    | "nodeConfigFiles"
  >
  readonly enroll: Pick<
    typeof EnrollRuntimeEntry,
    "RUNTIME_STAMP" | "enrollDevice" | "defaultEnrollPorts" | "sshTarget" | "devicesRevoke"
  >
  readonly account: Pick<
    typeof AccountRuntimeEntry,
    | "RUNTIME_STAMP"
    | "accountMembers"
    | "accountWhoami"
    | "openCustodyLog"
    | "readEngineSyncStatus"
    | "replaceFromSessionExpectation"
  >
  readonly custody: Pick<typeof CustodyRuntimeEntry, "RUNTIME_STAMP" | "custodyHandOver">
  readonly engine: Pick<typeof EngineRuntimeEntry, "RUNTIME_STAMP" | "defaultEnginePort">
  /** The sign-in file (account/sign-in-runtime-entry.ts), typed by its contract so the root never types the launcher. */
  readonly signIn: { readonly RUNTIME_STAMP: string; readonly signInInLauncher: InProcessSignIn }
}

type RuntimeFileName = keyof RuntimeFileExports

/** One test seam per lazily loaded file, named after its row: `loadThreadsRuntime` loads the `threads` row's file. */
export type RuntimeFileLoaders = {
  readonly [N in RuntimeFileName as `load${Capitalize<N>}Runtime`]?: () => Promise<RuntimeFileExports[N]>
}

export const RUNTIME_FILE_UNAVAILABLE = "runtime_file_unavailable"
export const RUNTIME_FILE_MISMATCH = "runtime_file_mismatch"

// A file that is missing loads on a later call once it is back; one whose evaluation failed stays failed for this process,
// because the platform's module loader keeps it (review 6075851574, MEDIUM 5), so the text names both recoveries.
const RUNTIME_FILE_MESSAGE =
  "A part of the omo SDK runtime could not be loaded. Reinstall or update the omo package, then retry; if it still fails, restart this process."

const MISMATCH_MESSAGE =
  "The omo SDK runtime installed on this device changed while this process was running. Restart the process to use it."

export const isPlainRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  (typeof value === "object" || typeof value === "function") && value !== null && !Array.isArray(value)

/**
 * The one loader of a lazily loaded runtime file, named by its row (`file`) and by `subject` in the logger port's
 * diagnostic ("The <subject> runtime file does not match this root: ..."); `importFile` is its import-map specifier's
 * import or the test seam. It answers `[load, refuse, mismatched]`: `load` imports the file once and keeps the import
 * until a refusal drops it, so the next call loads again; it checks this build's stamp, then `check` on the file's
 * exports, each read guarded (a getter that throws is a mismatch). `refuse` and `mismatched` answer internal_error with
 * fixed text and `details: { reason, file }`, the exception at the logger port alone; a caller uses them for what it
 * builds from the file. Positional in and out, so the root keeps no option or member names (its byte ceiling,
 * plugin/scripts/runtime-files.mjs).
 */
export function runtimeFileAccess<N extends RuntimeFileName, Checked>(
  file: N,
  subject: string,
  importFile: () => Promise<RuntimeFileExports[N]>,
  check: (exports: Readonly<Record<string, unknown>>) => Checked | string,
  onUnexpected: UnexpectedPort | undefined,
) {
  let loading: Promise<RuntimeFileExports[N]> | undefined
  const refuse = (error: unknown, message: string, reason?: string): OmoFailure => {
    loading = undefined
    const written = reportUnexpected(onUnexpected, error)
    return {
      kind: "error",
      error: {
        code: "internal_error",
        message: withUnexpectedLog(message, written),
        next_action: OMO_CODE_REGISTRY.internal_error.next_action,
        ...(reason === undefined ? {} : { details: { reason, file } }),
      },
    }
  }
  const mismatched = (mismatch: string): OmoFailure =>
    refuse(
      new Error(`The ${subject} runtime file does not match this root: ${mismatch}.`),
      MISMATCH_MESSAGE,
      RUNTIME_FILE_MISMATCH,
    )
  const load = async (): Promise<Checked | OmoFailure> => {
    let loaded: RuntimeFileExports[N]
    try {
      loaded = await (loading ??= importFile())
    } catch (error) {
      return refuse(error, RUNTIME_FILE_MESSAGE, RUNTIME_FILE_UNAVAILABLE)
    }
    let outcome: Checked | string
    try {
      const exports: Readonly<Record<string, unknown>> = isPlainRecord(loaded) ? loaded : {}
      outcome = exports.RUNTIME_STAMP === RUNTIME_STAMP ? check(exports) : "its build stamp is not this root's"
    } catch {
      outcome = "reading its exports threw"
    }
    return typeof outcome === "string" ? mismatched(outcome) : outcome
  }
  return [load, refuse, mismatched] as const
}
