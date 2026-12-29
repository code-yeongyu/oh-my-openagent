// The path categories and content signals that decide a pull request's macOS and Windows legs (#16456, #16737).
// macOS is at least as wide as dev's single full-matrix rule before #16737, and Windows is never narrowed; the one
// narrowing is a changed hunk that branches on the platform and names only win32 (ci-platform-rules.mjs).

// Inputs every leg reads: a change to one runs every OS.
export const GLOBAL_PATHS = [
  /(?:^|\/)package\.json$/,
  /(?:^|\/)(?:bun\.lockb?|Cargo\.(?:toml|lock)|package-lock\.json)$/,
  /(?:^|\/)bunfig[^/]*\.toml$/,
  /(?:^|\/)tsconfig[^/]*\.json$/,
  /^rust-toolchain\.toml$/,
  /^\.git(?:attributes|modules)$/,
  // Every workflow and CI file except repository metadata no job runs.
  /^\.github\/(?!ISSUE_TEMPLATE\/|assets\/|FUNDING\.yml$|pull_request_template\.md$)/,
  /^script\/ci-[^/]+$/,
  /^test-[^/]+\.ts$/,
  /^bun-test\.d\.ts$/,
  /^postinstall\.mjs$/,
  /^test-support\//,
]

// Platform machinery by location: native code, platform packages, platform-split tests, shell payloads, and the paths
// dev's rule already named (#16456).
export const OS_PATHS = [
  /^crates\//,
  /\.rs$/,
  /^packages\/oh-my-opencode-(?:darwin|linux|windows)-/,
  /\.(?:windows|posix|platform|win32|darwin|macos|linux)\.[^/]+$/,
  /\.(?:sh|bash|zsh|ps1|cmd|bat)$/,
  /(?:darwin|macos|launchd|keychain|windows|win32)/i,
  /^packages\/memory-core\/src\/(?:memfs|git|fs)\//,
  /(?:^|\/)(?:(?:[^/]*-)?locks?(?:-[^/]*)?\.(?:[cm]?[jt]s|rs)$|locks?\/)/,
  // Codex hook manifests at the plugin root and inside each component: every entry carries a Windows command.
  /^packages\/omo-codex\/plugin\/(?:components\/[^/]+\/)?hooks\//,
  /^packages\/utils\/src\/(?:runtime|command-executor|process-sweep)\//,
  /^packages\/omo-opencode\/src\/shared\/(?:command-executor\/|spawn-with-windows-hide\.ts$)/,
  /^packages\/senpi-task\/src\/runners\/rpc(?:-host)?\//,
  /^packages\/omo-senpi\/src\/components\/memory\/worker\//,
  /^script\/build-(?:omo-binary|binaries|omo-native)\.ts$/,
]

// Paths no OS leg reads differently: the web app and docs site, prose, repository metadata.
export function isOsNeutralPath(path) {
  if (path.startsWith("packages/web/") || path.startsWith("docs/") || path === ".github/workflows/web-ci.yml")
    return true
  if (/^\.github\/(?:ISSUE_TEMPLATE\/|assets\/|FUNDING\.yml$|pull_request_template\.md$)/.test(path)) return true
  if (/^changes\/(?:unreleased\/)?[^/]+\.md$/.test(path)) return true
  // Prose no test loads: root markdown and the repository's prose files by name. Other markdown (SKILL.md, prompt
  // and reference files) is loaded by skills and tests, so it falls open unless a test reaches it (#16737 audit).
  if (/^[^/]+\.mdx?$/i.test(path)) return true
  const name = path.slice(path.lastIndexOf("/") + 1)
  return /^(?:readme|changelog|changes|agents|claude|contributing|code_of_conduct|security|roadmap|third-party-notices|cla)(?:\.[a-z]{2}(?:-[a-z]{2})?)?\.mdx?$|^license(?:\.md|\.txt)?$/i.test(
    name,
  )
}

// Tool configuration below a directory (knip, oxlint, biome, *.config.*): read by the gates, not by a test as data.
export const toolConfigPath =
  /(?:^|\/)(?:knip[^/]*\.jsonc?|\.[^/]*rc(?:\.[a-z]+)?|biome\.jsonc?|[^/]+\.config\.[cm]?[jt]s)$/

// Hand-written code and the data a test reads as bytes below a directory: decided by their content.
export const codeFile = /\.(?:[cm]?[jt]sx?)$/
export const dataFile = /^[^/]+\/.+\.(?:json|jsonc|ya?ml|txt|csv|snap|svg|png|jpe?g|gif|webp|ico|css|html|toml)$/i

export const MAC_TOKENS =
  /\bdarwin\b|\bmacos\b|["'`]linux["'`]|launchd|launchctl|LaunchAgents|keychain|\/private\/(?:var|tmp)|\/proc\/|os\.type\(\)|\bsw_vers\b|\bditto\b|codesign|notariz|\bxattr\b|\.dylib\b|mach-?o\b|\bplutil\b|fsevents?|case-?insensitiv|\bkqueue\b|\bpbcopy\b|\bosascript\b/i
export const WIN_TOKENS =
  /win32|\bwindows\b|\\\\|\.cmd\b|\.ps1\b|powershell|pwsh|EPERM|EBUSY|path\.win32|windowsHide|junction|cmd\.exe|ProgramData|APPDATA|USERPROFILE|\bDACL\b|icacls/i
export const PLATFORM_BRANCH = /process\.platform|os\.platform\(|\bplatform\(\)/
export const SPAWN =
  /\bfrom\s+["'](?:node:)?child_process["']|\b(?:require|import)\(\s*["'](?:node:)?child_process["']\s*\)|\bBun\.(?:spawn|spawnSync|\$)\b/
const FS_IMPORT = /\bfrom\s+["'](?:node:)?fs(?:\/promises)?["']|\brequire\(\s*["'](?:node:)?fs(?:\/promises)?["']\s*\)/
const FS_DIVERGENT = /\b(?:rename|rm|rmdir|unlink|symlink|link|chmod)(?:Sync)?\s*\(/

export function hasDivergentFs(text) {
  return FS_IMPORT.test(text) && FS_DIVERGENT.test(text)
}

// A platform branch whose only platform name is win32: the one change that can affect Windows alone.
export function branchesOnWin32Only(hunks) {
  return /["'`]win32["'`]/.test(hunks) && !/["'`](?:darwin|linux|aix|freebsd|openbsd|sunos)["'`]/.test(hunks)
}

// The hunk bodies of a unified diff: changed and context lines, without the file and hunk headers.
export function hunkLines(diff) {
  const lines = []
  let inHunk = false
  for (const line of diff.split("\n")) {
    if (line.startsWith("@@")) inHunk = true
    else if (inHunk && /^[+ -]/.test(line) && !line.startsWith("+++") && !line.startsWith("---"))
      lines.push(line.slice(1))
  }
  return lines.join("\n")
}

// Preserve the side and line number for the summary. A line starting with ++ or -- inside a hunk
// is code, even though its diff representation looks like a file header.
export function* changedLines(diff) {
  let oldLine
  let newLine
  for (const line of diff.split("\n")) {
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line)
    if (header) {
      oldLine = Number(header[1])
      newLine = Number(header[2])
    } else if (oldLine !== undefined) {
      if (line.startsWith("-")) yield { text: line.slice(1), location: `-${oldLine++}` }
      else if (line.startsWith("+")) yield { text: line.slice(1), location: `+${newLine++}` }
      else if (line.startsWith(" ")) {
        oldLine++
        newLine++
      }
    }
  }
}
