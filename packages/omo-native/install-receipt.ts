import { randomUUID } from "node:crypto"
import { readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { posix, win32 } from "node:path"
import { isProvisionedExecutable } from "./compile-runtime"
import type { UpdateChannel } from "./compiled-update-channel"

// The standalone install receipt (docs/reference/omo-install-contract.md). The installer scripts write it
// (packages/get-worker/scripts/install.sh, install.ps1); this module keeps it true afterwards. A client that
// installed omo reads one file to learn where the launcher is and what version runs there, with no process to
// start and nothing to wait for.

/** The format written here and by the installers. A receipt without `schema` predates the contract. */
const INSTALL_RECEIPT_SCHEMA = 1
/** The receipt of one install, beside its launcher: installs into different directories never share it. */
export const SIDECAR_RECEIPT_NAME = ".omo-install.json"

/** How this module reaches the disk; a test stands in for a platform this host is not, or for a failing write. */
export type ReceiptIo = {
  /** The file's text, or undefined when there is no such file. */
  readonly read: (path: string) => string | undefined
  /** Replaces the file in one step: a reader sees the old receipt or the new one, never part of either. */
  readonly write: (path: string, text: string) => void
  readonly modifiedAt: (path: string) => Date
  readonly realpath: (path: string) => string
}

type InstallReceipt = {
  readonly binPath: string
  readonly version: string
  readonly schema: unknown
  readonly asset: unknown
  /** Every field as written, unknown ones included: a rewrite keeps what this version does not own. */
  readonly fields: Readonly<Record<string, unknown>>
}

type RunningLauncher = { readonly version: string; readonly asset: string }

const isMissing = (error: unknown): boolean => error instanceof Error && "code" in error && error.code === "ENOENT"

const nodeIo: ReceiptIo = {
  read(path) {
    try {
      return readFileSync(path, "utf8")
    } catch (error) {
      if (isMissing(error)) return undefined
      throw error
    }
  },
  write(path, text) {
    const next = `${path}.tmp-${randomUUID()}`
    try {
      writeFileSync(next, text, { mode: 0o600, flag: "wx" })
      renameSync(next, path)
    } finally {
      rmSync(next, { force: true })
    }
  },
  modifiedAt: (path) => statSync(path).mtime,
  realpath: realpathSync.native,
}

/** A standalone receipt as an installer wrote it; undefined for anything else, which is never rewritten. */
function parseInstallReceipt(text: string): InstallReceipt | undefined {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (error) {
    if (error instanceof SyntaxError) return undefined
    throw error
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
  const fields: Record<string, unknown> = Object.fromEntries(Object.entries(value))
  const { method, binPath, version, schema, asset } = fields
  if (method !== "standalone" || typeof binPath !== "string" || typeof version !== "string") return undefined
  return { binPath, version, schema, asset, fields }
}

const states = (receipt: InstallReceipt, running: RunningLauncher): boolean =>
  receipt.schema === INSTALL_RECEIPT_SCHEMA && receipt.version === running.version && receipt.asset === running.asset

/** A beta install stays on beta when it moves to a plain X.Y.Z, which is how a beta is published (#17678). */
const channelAfter = (receipt: InstallReceipt | undefined, version: string): UpdateChannel =>
  version.includes("-") || receipt?.fields["channel"] === "beta" ? "beta" : "latest"

/** `receipt` once it states what runs at its launcher. Only a changed version moves the channel and the time. */
function reconciled(receipt: InstallReceipt, running: RunningLauncher, replacedAt: () => string): string {
  const replaced =
    receipt.version === running.version
      ? {}
      : { channel: channelAfter(receipt, running.version), installedAt: replacedAt() }
  // The first spread fixes the key order (schema first, then the installer's own order); the last, the values.
  const order = { schema: INSTALL_RECEIPT_SCHEMA }
  const owned = { ...order, version: running.version, asset: running.asset, ...replaced }
  return `${JSON.stringify({ ...order, ...receipt.fields, ...owned }, null, 2)}\n`
}

const pathOf = (platform: NodeJS.Platform): typeof posix => (platform === "win32" ? win32 : posix)

/** Where a receipt for `launcher` can be: beside it, then the home's record of the most recent installer run. */
function receiptFiles(launcher: string, omoHome: string, path: typeof posix, io: ReceiptIo): readonly string[] {
  let installDir = path.dirname(launcher)
  try {
    installDir = path.dirname(io.realpath(launcher))
  } catch (error) {
    // A launcher replaced or removed under this process keeps the directory it was started from.
    if (!(error instanceof Error)) throw error
  }
  return [path.join(installDir, SIDECAR_RECEIPT_NAME), path.join(omoHome, "install.json")]
}

function receiptNaming(
  launcher: string,
  file: string,
  platform: NodeJS.Platform,
  io: ReceiptIo,
): InstallReceipt | undefined {
  const text = io.read(file)
  const receipt = text === undefined ? undefined : parseInstallReceipt(text)
  if (receipt === undefined) return undefined
  return isProvisionedExecutable(receipt.binPath, launcher, platform, io.realpath) ? receipt : undefined
}

/** The channel updates of `launcher` follow: what its receipt records, else what its version says. */
export function installUpdateChannel(input: {
  readonly launcher: string
  readonly version: string
  readonly omoHome: string
}): UpdateChannel {
  const platform = process.platform
  for (const file of receiptFiles(input.launcher, input.omoHome, pathOf(platform), nodeIo)) {
    const receipt = receiptNaming(input.launcher, file, platform, nodeIo)
    if (receipt !== undefined) return channelAfter(receipt, input.version)
  }
  return channelAfter(undefined, input.version)
}

/**
 * Makes every receipt that names `launcher` state the version and asset that run there now. Called on each
 * launcher start, so it holds whoever replaced the binary: the installer, `omo update` (this build's or an older
 * one's, whose `--version` probe of the new binary is such a start), or a copy by hand. A receipt that names
 * another launcher, or is not a standalone receipt, is left as it is, and none is created. Never throws: a
 * receipt that cannot be read or written is reported and the start goes on.
 */
export function reconcileInstallReceipts(input: {
  readonly launcher: string
  readonly version: string
  readonly asset: string
  /** The omo home (omoHomeDir), whose `install.json` records the most recent installer run. */
  readonly omoHome: string
  readonly platform?: NodeJS.Platform
  readonly io?: ReceiptIo
  readonly report?: (line: string) => void
}): void {
  const platform = input.platform ?? process.platform
  const io = input.io ?? nodeIo
  const report = input.report ?? ((line: string) => void process.stderr.write(`${line}\n`))
  const path = pathOf(platform)
  let replacedAt: string | undefined
  const launcherReplacedAt = (): string =>
    (replacedAt ??= io
      .modifiedAt(input.launcher)
      .toISOString()
      .replace(/\.\d+Z$/, "Z"))
  for (const file of receiptFiles(input.launcher, input.omoHome, path, io)) {
    try {
      const receipt = receiptNaming(input.launcher, file, platform, io)
      if (receipt === undefined || states(receipt, input)) continue
      io.write(file, reconciled(receipt, input, launcherReplacedAt))
    } catch (error) {
      if (!(error instanceof Error)) throw error
      report(`omo: could not refresh the install receipt ${file}: ${error.message}`)
    }
  }
}
