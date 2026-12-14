// Which non-Linux OS legs a pull request's changed path needs (#16456, #16737). Fail open: a path runs the macOS and
// Windows legs unless it is in a category mapped here as Linux-safe (hand-written source that passes the content
// probes, tests, prose, data files, generated bundles with a mapped producer and freshness check) and no rule below
// names it. Workflow and CI files, lockfiles, root and package configuration, native (Rust) code and unmapped generated
// files always run both, as does any path this file does not map.
// Every OS-specific rule names the OS whose behavior it guards: most of them exist for Windows (PowerShell/cmd payloads,
// EBUSY/EPERM retries, console handles, windowsHide), and the hosted pool has only five macOS slots for the whole
// account, so a Windows-only rule no longer sends a pull request to macOS. A rule that guards POSIX userland or process
// behavior the BSD side can break (shell scripts, ps output, git fsmonitor, lock liveness) names both.

const BOTH = { macos: true, windows: true }
const MACOS = { macos: true, windows: false }
const WINDOWS = { macos: false, windows: true }
const NONE = { macos: false, windows: false }

// Paths whose behavior is known to diverge on Windows or macOS (#16456). #16435 changed memfs hook scripts, passed the
// Linux-only PR run and broke Windows on dev.
const platformSensitivePaths = [
  // MemFS: git hook script generators, hook/secret-scanner parity and the hooks-path contract (#16435).
  { pattern: /^packages\/memory-core\/src\/memfs\//, os: BOTH },
  // Memory git boundary: git spawning, exec environment, win32 executable lookup, fsmonitor, repo lock sweeps.
  { pattern: /^packages\/memory-core\/src\/git\//, os: BOTH },
  // Memory resilient fs: rename contention and remove-tree retries on EBUSY/EPERM.
  { pattern: /^packages\/memory-core\/src\/fs\//, os: WINDOWS },
  // Lock helpers anywhere (locks/, lock.ts, config-lock.ts, lock-scans.ts, lock/dacl.rs): O_EXCL, rename, ACLs and
  // owner-liveness probes differ.
  { pattern: /(?:^|\/)(?:(?:[^/]*-)?locks?(?:-[^/]*)?\.(?:[cm]?[jt]s|rs)$|locks?\/)/, os: BOTH },
  // Platform-split tests and their bunfig: *.windows.test.ts / *.win32.* for Windows, *.posix.* / *.darwin.* for macOS
  // (Linux runs the POSIX side already), *.platform.* for both.
  { pattern: /\.(?:windows|win32)\.[^/]+$/, os: WINDOWS },
  { pattern: /\.(?:posix|darwin)\.[^/]+$/, os: MACOS },
  { pattern: /\.platform\.[^/]+$/, os: BOTH },
  // Shell payloads: POSIX shell differs on macOS (bash 3.2, BSD sed/stat/date); PowerShell and cmd are Windows.
  { pattern: /\.(?:sh|bash)$/, os: BOTH },
  { pattern: /\.(?:ps1|cmd|bat)$/, os: WINDOWS },
  // Codex hook manifests: each entry's POSIX `command` runs the same on Linux; its `commandWindows` line is PowerShell.
  { pattern: /^packages\/omo-codex\/plugin\/hooks\//, os: WINDOWS },
  // Shared process boundary: spawn, Git Bash discovery, which, shell/hook command execution, process sweep (ps).
  { pattern: /^packages\/utils\/src\/(?:runtime|command-executor|process-sweep)\//, os: BOTH },
  // The OpenCode copies of the shell/hook command executor and the windowsHide spawn wrapper.
  { pattern: /^packages\/omo-opencode\/src\/shared\/command-executor\//, os: BOTH },
  { pattern: /^packages\/omo-opencode\/src\/shared\/spawn-with-windows-hide\.ts$/, os: WINDOWS },
  // The senpi-task RPC child-process runner (spawn, stdio framing, process-tree kill).
  { pattern: /^packages\/senpi-task\/src\/runners\/rpc(?:-host)?\//, os: BOTH },
  // The memory worker process supervisor.
  { pattern: /^packages\/omo-senpi\/src\/components\/memory\/worker\//, os: BOTH },
  // macOS-only surfaces named in the path: darwin/macOS code, launchd, keychain, code signing and notarization, plists.
  {
    pattern:
      /(?:^|[/._-])(?:darwin|macos|launchd|launchctl|launch-?agents?|keychain|codesign|notari[sz](?:e|ation)|plist)(?:[/._-]|$)/i,
    os: MACOS,
  },
  // CI itself: every workflow, workflow script and CI config, and the classifier and guard that pick the OS legs.
  { pattern: /^\.github\/(?!ISSUE_TEMPLATE\/|assets\/|FUNDING\.yml$|pull_request_template\.md$)/, os: BOTH },
  { pattern: /^script\/ci-(?:fast-path|platform-rules|leg-tests-guard)\.mjs$/, os: BOTH },
  // Lockfiles (a dependency's native build or platform package can change on any OS).
  { pattern: /(?:^|\/)(?:bun\.lockb?|Cargo\.lock|package-lock\.json|yarn\.lock|pnpm-lock\.yaml)$/, os: BOTH },
  // Root configuration (any file at the repository root but prose), and a package's manifest or build configuration.
  { pattern: /^(?!.*\.mdx?$)[^/]+$/i, os: BOTH },
  {
    pattern: /^packages\/[^/]+\/(?:package\.json|tsconfig[^/]*\.json|bunfig[^/]*\.toml|Cargo\.toml|build\.rs)$/,
    os: BOTH,
  },
  // Native code: Rust crates build per target triple.
  { pattern: /^crates\/|\.rs$/, os: BOTH },
  // The standalone binary build the native-binary-parity legs run on macOS and Windows.
  { pattern: /^script\/build-(?:omo-binary|binaries|omo-native)\.ts$/, os: BOTH },
]

// The Linux-safe categories: a changed path in one of them that no rule above names runs only the Linux legs. Source
// files are still probed for platform work (platformsOfContent); prose and data read the same bytes on every OS.
const linuxSafePaths = [
  // Hand-written source and tests below a directory (root-level files are configuration, above).
  /^[^/]+\/.+\.(?:[cm]?[jt]s|tsx|jsx)$/,
  // Prose anywhere: docs, prompts and skills (SKILL.md), changelog fragments, AGENTS.md.
  /\.mdx?$/i,
  // Data a test or a prompt reads as text or bytes, below a directory.
  /^[^/]+\/.+\.(?:json|jsonc|ya?ml|txt|csv|snap|svg|png|jpe?g|gif|webp|ico|css|html)$/i,
  // Repository metadata no CI leg runs.
  /^\.github\/(?:ISSUE_TEMPLATE\/|assets\/|FUNDING\.yml$|pull_request_template\.md$)/,
  // The web app and the docs site, which the OS legs never load.
  /^(?:packages\/web|docs)\//,
]

// Committed generated bundles whose producer is known and whose freshness a check proves on every pull request: such a
// bundle follows the sources it is built from, which are classified on their own paths, so a regenerated bundle riding
// along with a source change does not send the pull request to every OS (45 of 150 merged PRs would otherwise run
// every OS for the bundle alone). The checks run unscoped on every non-web pull request. Any other generated path (no
// producer mapped here) runs every OS.
export const GENERATED_BUNDLES = [
  {
    pattern: /^packages\/omo-senpi\/plugin\//,
    producer:
      "packages/omo-senpi/plugin/scripts/build-extension.mjs, build-install.mjs, bundle-inputs.mjs (bun run build:senpi-plugin)",
    sources: "packages/omo-senpi/src and the workspace packages it bundles",
    check:
      "ci.yml senpi-bundle-check: build-extension.mjs --check, build-install.mjs --check, bun run bundle-inputs:check",
  },
  {
    pattern: /^packages\/omo-codex\/scripts\/install-dist\//,
    producer: "script/build-codex-install.ts (bun run build:codex-install)",
    sources: "packages/omo-codex/scripts/install and the modules it imports",
    check: "script/codex-install-bundle-freshness.test.ts (root suite, test-linux remainder)",
  },
  {
    pattern: /^packages\/omo-native\/bin\/lib\/brand-logo\.generated\.(?:js|d\.ts)$/,
    producer: "script/build-brand-logo.ts",
    sources: "the brand icon asset",
    check: "ci.yml senpi-bundle-check: bun run brand-logo:check",
  },
]
const generatedPath = /(?:^|\/)(?:dist|install-dist)\/|\.generated\.|^packages\/omo-senpi\/plugin\//

/** The OS legs a changed path selects by its name: the rules that name it, else both unless it is Linux-safe. */
export function platformsOfPath(path) {
  if (GENERATED_BUNDLES.some(({ pattern }) => pattern.test(path))) return { ...NONE }
  if (generatedPath.test(path)) return { ...BOTH }
  const result = { ...NONE }
  let named = false
  for (const { pattern, os } of platformSensitivePaths) {
    if (!pattern.test(path)) continue
    named = true
    result.macos ||= os.macos
    result.windows ||= os.windows
  }
  if (named) return result
  return linuxSafePaths.some((pattern) => pattern.test(path)) ? result : { ...BOTH }
}

export function isPlatformSensitivePath(path) {
  const { macos, windows } = platformsOfPath(path)
  return macos || windows
}

// Fail-safe for a path the list does not name: a hand-written source file that spawns a process, branches on the
// platform or calls an fs operation whose semantics differ on Windows (rename/rm/unlink over open handles, symlink
// privileges, chmod) selects the OS it can break. Test files are not probed (their temp-fixture fs calls would send
// most pull requests to the full matrix); generated bundles mirror sources that are classified on their own path.
// The platform and darwin signals are narrowed to the changed hunks with their three context lines (#16412): a file
// that branches on process.platform somewhere else is not platform work when this change does not touch that code. A
// file that imports child_process or calls an fs operation whose semantics differ on Windows is probed whole: a
// hand-written call-span scanner missed aliased calls, edits inside multi-line arguments, removed calls and regex
// literals (#16589 review).
const probedSource = /\.(?:[cm]?[jt]s|tsx)$/
const unprobedPath =
  /\.test\.|\.test-support\.|(?:^|\/)(?:test|tests|__tests__|__fixtures__|fixtures|dist|install-dist)\/|\.generated\.|^packages\/omo-senpi\/plugin\//
const spawnSignal =
  /\bfrom\s+["'](?:node:)?child_process["']|\b(?:require|import)\(\s*["'](?:node:)?child_process["']\s*\)|\bBun\.(?:spawn|spawnSync|\$)\b/
const platformSignal = /\bprocess\.platform\b/
const fsImportSignal =
  /\bfrom\s+["'](?:node:)?fs(?:\/promises)?["']|\brequire\(\s*["'](?:node:)?fs(?:\/promises)?["']\s*\)/
const divergentFsCall = /\b(?:rename|rm|rmdir|unlink|symlink|link|chmod)(?:Sync)?\s*\(/
// macOS-only machinery a change can name: the darwin platform string, launchd, Keychain, code signing, plists, the
// /private/var temp realpath, BSD tools whose output or flags differ from GNU.
const darwinSignal =
  /["'`]darwin["'`]|\bmacos\b|\blaunchctl\b|\bLaunchAgents\b|\bkeychain\b|\bcodesign\b|\bnotarytool\b|\.plist\b|\/private\/var\b|\bosascript\b|\bsw_vers\b|\bhdiutil\b|\bxattr\b/i
const win32Mention = /["'`]win32["'`]/

// The hunk bodies of a unified diff: changed and context lines, without the file and hunk headers.
function hunkLines(diff) {
  const lines = []
  let inHunk = false
  for (const line of diff.split("\n")) {
    if (line.startsWith("@@")) inHunk = true
    else if (inHunk && /^[+ -]/.test(line) && !line.startsWith("+++") && !line.startsWith("---"))
      lines.push(line.slice(1))
  }
  return lines.join("\n")
}

/** The OS legs a changed file's content selects, from its whole text and its changed hunks. */
function platformsOfContent(path, readChangedFile, readChangedDiff) {
  if (!probedSource.test(path) || unprobedPath.test(path)) return { ...NONE }
  const diff = readChangedDiff(path)
  // A deleted file is judged by the lines it removed.
  const content = readChangedFile(path) ?? (diff === undefined ? undefined : hunkLines(diff))
  if (content === undefined) return { ...NONE }
  const changed = diff === undefined ? content : hunkLines(diff)
  const spawns = spawnSignal.test(content)
  const branches = platformSignal.test(changed)
  return {
    // A spawn or platform branch on the POSIX side runs the same on Linux, unless the change names macOS machinery.
    // A platform branch that does not mention win32 (`!== "linux"`) is a macOS branch as well.
    macos:
      darwinSignal.test(changed) || (branches && !win32Mention.test(changed)) || (spawns && darwinSignal.test(content)),
    windows: spawns || branches || (fsImportSignal.test(content) && divergentFsCall.test(content)),
  }
}

/** The OS legs a pull request's changed paths select. */
export function platformsOfChange(changedPaths, readChangedFile, readChangedDiff) {
  const result = { ...NONE }
  for (const path of changedPaths) {
    for (const os of [platformsOfPath(path), platformsOfContent(path, readChangedFile, readChangedDiff)]) {
      result.macos ||= os.macos
      result.windows ||= os.windows
    }
    if (result.macos && result.windows) break
  }
  return result
}
