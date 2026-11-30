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

const NODE_SHEBANG = "#!/usr/bin/env node\n"
// sh executes the second line; JS sees a string expression followed by a comment. No install
// paths are interpolated into code, so spaces, quotes and newlines in BUN_INSTALL stay data.
const PRELUDE_HEAD = "#!/bin/sh\n':' //;"
const EXEC_BUN = `for b in "\${BUN_INSTALL:-$HOME/.bun}/bin/bun" "$HOME/.bun/bin/bun"; do if [ -x "$b" ]; then exec "$b" "$0" "$@"; fi; done; if command -v bun >/dev/null 2>&1; then exec bun "$0" "$@"; fi;`
const EXEC_NODE = `if command -v node >/dev/null 2>&1; then exec node "$0" "$@"; fi;`
// Reached only when no runtime exists: one line naming the fix instead of `env: node: not found`.
const NO_RUNTIME = `echo "omo: no JavaScript runtime found: put Node.js (>= 24) or Bun (>= 1.4) on PATH, or install the standalone omo: curl -fsSL https://get.omo.dev/install.sh | bash" >&2; exit 127`
// A bun-global install starts on bun (#7273); every other install keeps node first, as its shipped
// `#!/usr/bin/env node` did, and only falls back to bun where node is missing (#15865).
const BUN_PRELUDE = `${PRELUDE_HEAD} if [ "$OMO_RUNTIME" != node ]; then ${EXEC_BUN} fi; ${EXEC_NODE} ${NO_RUNTIME}\n`
const NODE_PRELUDE = `${PRELUDE_HEAD} if [ "$OMO_RUNTIME" != bun ]; then ${EXEC_NODE} fi; ${EXEC_BUN} ${EXEC_NODE} ${NO_RUNTIME}\n`

const BIN_ENTRIES = [
  { label: "bin", segments: ["bin", "omo"] },
  { label: "node-modules-bin", segments: ["install", "global", "node_modules", ".bin", "omo"] },
]

/** Prepare only the package-owned file. Bun's bin symlinks must never become regular files. */
function prepareEntrypoint(io, prelude) {
  const source = io.readFile(io.scriptPath, "utf8")
  if (source.startsWith(prelude)) return
  let body
  if (source.startsWith(NODE_SHEBANG)) body = source.slice(NODE_SHEBANG.length)
  else if (source.startsWith(PRELUDE_HEAD)) body = source.slice(source.indexOf("\n", PRELUDE_HEAD.length) + 1)
  else throw new Error("unrecognized omo entrypoint")
  const temporary = `${io.scriptPath}.${io.pid}.tmp`
  try {
    io.write(temporary, prelude + body, { mode: 0o755 })
    io.chmod(temporary, 0o755)
    io.rename(temporary, io.scriptPath)
  } finally {
    io.remove(temporary, { force: true })
  }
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
 * launches also repair older installs. A bun-global install gets the bun-first prelude and has its
 * legacy marked wrappers restored; any other POSIX install (npm global, project-local) gets the
 * node-first prelude. Prepare the entrypoint before replacing old marked wrappers, so a failed
 * preparation leaves their working Bun launch path intact. Windows keeps the shipped Node
 * entrypoint, whose shebang its npm and bun shims are generated from.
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
    warn: input.warn ?? ((message) => console.error(message)),
  }

  if (platform !== "darwin" && platform !== "linux")
    return { action: "skipped-platform", error: undefined, entries: [] }
  const bunGlobal = isUnderBunGlobalTree(input.scriptPath, { env, homedir, platform, realpath: io.realpath })
  // Only an installed copy is ever rewritten: a source checkout's tracked bin/omo.js stays as shipped.
  if (!bunGlobal && !input.scriptPath.endsWith("/node_modules/omo-ai/bin/omo.js")) {
    return { action: "skipped-install", error: undefined, entries: [] }
  }
  if (bunGlobal && !findBunBinary({ env, homedir, platform, exists: input.exists, realpath: io.realpath })) {
    return { action: "skipped-no-bun", error: undefined, entries: [] }
  }
  try {
    prepareEntrypoint(io, bunGlobal ? BUN_PRELUDE : NODE_PRELUDE)
  } catch (error) {
    if (env.OMO_DEBUG) io.warn(`omo: entrypoint left untouched at ${io.scriptPath}: ${error.message}`)
    return { action: "failed", error: error.message, entries: [] }
  }
  if (!bunGlobal) return { action: "prepared-entry", error: undefined, entries: [] }

  const entries = BIN_ENTRIES.map((entry) => repairBinEntry(entry, bunRoot(env, homedir, platform), io))
  const primary = entries[0]
  return { action: primary.action, error: primary.error, entries }
}
