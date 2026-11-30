import {
  chmodSync,
  lstatSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { userHomeDir } from "./agent-dir.js"
import { dirname, join, relative } from "node:path"
import { bunRoot, findBunBinary, isUnderBunGlobalTree } from "./bun-runtime.js"

// bin/omo.js ships as `#!/usr/bin/env node` (the line npm's and bun's Windows shims are generated
// from) followed by its shell launcher line, which JS reads as a string and a comment. Preparing an
// installed copy only swaps that first line for `#!/bin/sh`, so sh runs the launcher line: bun, then
// node, then one line naming the fix (#9293, #15865).
const NODE_SHEBANG = "#!/usr/bin/env node"
const SH_SHEBANG = "#!/bin/sh"
const LAUNCHER_LINE = '":" //;'
const INSTALLED_ENTRY = /\/node_modules\/omo-ai\/bin\/omo\.js$/

const BIN_ENTRIES = [
  { label: "bin", segments: ["bin", "omo"] },
  { label: "node-modules-bin", segments: ["install", "global", "node_modules", ".bin", "omo"] },
]

/**
 * Prepare only the package-owned file, and only its first line. Bun's bin symlinks must never become
 * regular files. The real path must be `<package>/bin/omo.js` of an installed omo-ai, a regular file
 * owned by this user; anything else is left alone. An already prepared file is never written again,
 * and the swap is a same-directory temp file renamed over it with the original mode, so a racing
 * launch only ever sees the old or the new file.
 */
function prepareEntrypoint(io) {
  const real = io.realpath(io.scriptPath)
  const packageDir = io.realpath(dirname(dirname(io.scriptPath)))
  if (!INSTALLED_ENTRY.test(real) || real !== join(packageDir, "bin", "omo.js")) return "skipped-install"
  const stats = io.lstat(real)
  if (!stats.isFile()) return "skipped-install"
  if (io.uid !== undefined && stats.uid !== io.uid) return "skipped-owner"
  const source = io.readFile(real, "utf8")
  const lineEnd = source.indexOf("\n")
  const shebang = source.slice(0, lineEnd)
  const rest = source.slice(lineEnd + 1)
  if (lineEnd < 0 || !rest.startsWith(LAUNCHER_LINE)) throw new Error("no shell launcher line in the omo entrypoint")
  if (shebang === SH_SHEBANG) return "current"
  if (shebang !== NODE_SHEBANG) throw new Error("unrecognized omo entrypoint")
  const mode = stats.mode & 0o7777
  const temporary = `${real}.${io.pid}.tmp`
  try {
    io.write(temporary, `${SH_SHEBANG}\n${rest}`, { mode })
    io.chmod(temporary, mode)
    io.rename(temporary, real)
  } finally {
    io.remove(temporary, { force: true })
  }
  return "prepared"
}

function restoreLegacyBin(binPath, io) {
  let stats
  try {
    stats = io.lstat(binPath)
  } catch {
    return "absent-bin"
  }
  if (stats.isSymbolicLink()) {
    return io.realpath(binPath) === io.scriptPath ? "current" : "foreign-link"
  }
  if (!stats.isFile()) return "foreign-entry"
  const source = io.readFile(binPath, "utf8")
  const legacy = /^#!\/bin\/sh\n# omo-ai bun launcher shim v\d+[^\n]*\n/.exec(source)
  if (!legacy || !source.slice(legacy[0].length).startsWith(`# entry: ${io.scriptPath}\n`)) return "foreign-file"
  const temporary = `${binPath}.${io.pid}.tmp`
  try {
    io.symlink(relative(io.realpath(dirname(binPath)), io.scriptPath), temporary)
    io.rename(temporary, binPath)
  } finally {
    io.remove(temporary, { force: true })
  }
  return "repaired"
}

function repairBinEntry(entry, root, io) {
  const path = join(root, ...entry.segments)
  try {
    return { label: entry.label, path, action: restoreLegacyBin(path, io), error: undefined }
  } catch (error) {
    if (io.env.OMO_DEBUG) io.warn(`omo: bun launcher migration left untouched at ${path}: ${error.message}`)
    return { label: entry.label, path, action: "failed", error: error.message }
  }
}

/**
 * Trusted postinstall prepares the entrypoint so `omo` starts without node on PATH (#9293, #15865);
 * launches also repair older installs. Every POSIX install (bun global, npm global, project-local) is
 * prepared; a bun-global one also has its legacy marked wrappers restored. Prepare the entrypoint
 * before replacing old marked wrappers, so a failed preparation leaves their working Bun launch path
 * intact. Windows keeps the shipped Node entrypoint, whose shebang its npm and bun shims are generated
 * from. A failure never blocks the launch: it is reported in one stderr line and the launch goes on.
 */
export function ensureBunBinShim(input) {
  const env = input.env ?? process.env
  const homedir = input.homedir ?? userHomeDir
  const platform = input.platform ?? process.platform
  const io = {
    env,
    scriptPath: input.scriptPath,
    lstat: input.lstat ?? lstatSync,
    realpath: input.realpath ?? realpathSync,
    readFile: input.readFile ?? readFileSync,
    write: input.write ?? writeFileSync,
    rename: input.rename ?? renameSync,
    chmod: input.chmod ?? chmodSync,
    symlink: input.symlink ?? symlinkSync,
    remove: input.remove ?? rmSync,
    pid: input.pid ?? process.pid,
    uid: "uid" in input ? input.uid : process.getuid?.(),
    warn: input.warn ?? ((message) => console.error(message)),
  }

  if (platform !== "darwin" && platform !== "linux")
    return { action: "skipped-platform", error: undefined, entries: [] }
  const bunGlobal = isUnderBunGlobalTree(input.scriptPath, { env, homedir, platform, realpath: io.realpath })
  if (bunGlobal && !findBunBinary({ env, homedir, platform, exists: input.exists, realpath: io.realpath })) {
    return { action: "skipped-no-bun", error: undefined, entries: [] }
  }
  let entry
  try {
    entry = prepareEntrypoint(io)
  } catch (error) {
    io.warn(`omo: could not prepare ${io.scriptPath} to start without node: ${error.message}`)
    return { action: "failed", error: error.message, entries: [] }
  }
  if (entry === "skipped-install" || entry === "skipped-owner") return { action: entry, error: undefined, entries: [] }
  if (!bunGlobal) return { action: `${entry}-entry`, error: undefined, entries: [] }

  const entries = BIN_ENTRIES.map((entry) => repairBinEntry(entry, bunRoot(env, homedir, platform), io))
  const primary = entries[0]
  return { action: primary.action, error: primary.error, entries }
}
