// The launch classification omo.js's registration half runs before any sidecar loads. It has no sidecar or
// private-fds import, so the compiled-executable fixture imports the same function the loader uses.

const CAPTURED_TABLE_KEY = Symbol.for("senpi.private-fds.v3")
const TABLE_ENV = "SENPI_PRIVATE_FDS"
const FINAL_ENV = "SENPI_PRIVATE_FDS_FINAL"
// The launcher's table moved off process.env at registration when senpi's CLI had not captured it (#12057). It lives on
// globalThis because the sidecar that puts it back for senpi's capture is a separate module instance.
const DEFERRED_TABLE_KEY = Symbol.for("omo.memory-sync.deferred-private-fds.v1")

type DeferredTable = { readonly table: string; readonly final: string | undefined }
type ClassificationGlobal = typeof globalThis & {
  [CAPTURED_TABLE_KEY]?: { readonly present?: unknown }
  [DEFERRED_TABLE_KEY]?: DeferredTable
}

const classification = globalThis as ClassificationGlobal

/**
 * Whether the launch carried a private-descriptor table at all (a declared memory-sync implies one): senpi's captured
 * table when its CLI captured it, else the launcher's table, deferred at registration or still in this process's env,
 * which the claim then captures.
 */
export function launchCarriedPrivateTable(): boolean {
  const captured = classification[CAPTURED_TABLE_KEY]
  if (captured) return captured.present === true
  return Boolean(classification[DEFERRED_TABLE_KEY]?.table ?? process.env[TABLE_ENV])
}

/**
 * Main thread, at registration: when senpi's CLI did not capture the table, take the declaration variables off
 * process.env now, so no child process spawned before the sidecar's claim inherits them (#12057). The claim puts them
 * back for senpi's capture, which removes them again, in one synchronous evaluation (privateFdsCapture.ts).
 */
export function deferUncapturedPrivateTable(): void {
  if (classification[CAPTURED_TABLE_KEY] || classification[DEFERRED_TABLE_KEY]) return
  const table = process.env[TABLE_ENV]
  if (!table) return
  classification[DEFERRED_TABLE_KEY] = { table, final: process.env[FINAL_ENV] }
  delete process.env[TABLE_ENV]
  delete process.env[FINAL_ENV]
}

/** Puts a deferred table back on process.env for senpi's capture, once; a table senpi already captured stays captured. */
export function restoreDeferredPrivateTable(): void {
  const deferred = classification[DEFERRED_TABLE_KEY]
  if (deferred === undefined) return
  delete classification[DEFERRED_TABLE_KEY]
  if (classification[CAPTURED_TABLE_KEY]) return
  process.env[TABLE_ENV] = deferred.table
  if (deferred.final !== undefined) process.env[FINAL_ENV] = deferred.final
}
