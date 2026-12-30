// Shared inputs to the platform jobs. Other workflow files, repository metadata and Linux-only
// automation do not run on either platform (#18156).
export const GLOBAL_PATHS = [
  /^\.github\/workflows\/ci(?:-platform)?\.yml$/,
  /^\.github\/scripts\/(?:ci-codex-platform-(?:build|node)|write-job-summary)\.sh$/,
  /^script\/ci-(?:fast-path|platform-(?:bundles|lock|reach|related|rules|signals|tests)|leg-tests-guard)\.mjs$/,
  /^script\/(?:remove-stale-self-package-tests|build-(?:omo-binary|codex-install|omo-native))\.ts$/,
  /^packages\/omo-senpi\/plugin\/scripts\/(?:stage-(?:lsp-daemon-runtime|ast-grep-mcp-runtime|x-search-skill)|build-(?:extension|stamp|daemon-launch-spec|install)|sync-skills|embed-directive)\.mjs$/,
  /^script\/qa\/omo-native-parity-smoke\.mjs$/,
  /^(?:bun\.lockb|rust-toolchain\.toml|\.git(?:attributes|modules))$/,
  /^bunfig(?:\.root-shard-1b|\.win2\.parallel)?\.toml$/,
  /^(?:test-(?:env|setup)\.ts|bun-test\.d\.ts|postinstall\.mjs)$/,
]

export const MAC_PATH = /(?:^|[./_-])(?:darwin|macos|launchd|keychain)(?:[./_-]|$)|\.posix\./i
export const WIN_PATH = /(?:^|[./_-])(?:win32|windows)(?:[./_-]|$)|\.(?:ps1|bat|cmd|exe|dll)$/i
export const OS_PATHS = [
  /^crates\//,
  /\.(?:rs|node|so)$/,
  /\.(?:platform|linux)\.[^/]+$/,
  /^packages\/omo-native\/bin\/[^/.]+$/,
  /^packages\/utils\/src\/(?:runtime\/spawn[^/]*|command-executor\/.+|process-sweep\/.+)\.[cm]?[jt]s$/,
  /^packages\/omo-opencode\/src\/shared\/command-executor\//,
  /^packages\/senpi-task\/src\/runners\/(?:rpc(?:-host)?\/)?(?:spawn|rpc-process|process-runner)(?:[-.])(?!windows\.|darwin\.|posix\.)/,
  /^packages\/omo-senpi\/src\/components\/memory\/worker\/spawn-supervisor\./,
]

export const codeFile = /\.[cm]?[jt]sx?$/
export const dataFile = /\.(?:jsonc?|ya?ml|txt|csv|snap|svg|css|html|toml|lock)$/i

export const MAC_TOKENS =
  /\bdarwin\b|\bmacos\b|launchd|launchctl|LaunchAgents|keychain|\/private\/(?:var|tmp)|\/proc\/|os\.type\(\)|\bsw_vers\b|\bditto\b|codesign|notariz|\bxattr\b|\.dylib\b|mach-?o\b|\bplutil\b|fsevents?|case-?insensitiv|\bkqueue\b|\bpbcopy\b|\bosascript\b/i
export const WIN_TOKENS =
  /win32|\bwindows\b|[A-Za-z]:\\\\|\.cmd\b|\.ps1\b|powershell|pwsh|EPERM|EBUSY|path\.win32|windowsHide|\bjunction\b|cmd\.exe|ProgramData|APPDATA|USERPROFILE|\bDACL\b|icacls/i
export const PLATFORM_BRANCH = /process\.platform|os\.platform\(|\bplatform\(\)/
export const SPAWN =
  /["'](?:node:)?child_process["']|\b(?:spawn(?:Sync|Child)?|execFile(?:Sync)?|execSync|fork)\s*\(|\bBun\.\$|\b(?:stdio|detached|shell)\s*:\s*(?:\[|true|false|["'])/

export function hasDivergentFs(text) {
  return /\b(?:rename|rm|rmdir|unlink|symlink|link|chmod)(?:Sync)?\s*\(/.test(text)
}

export function branchesOnWin32Only(text) {
  return /["'` ]win32["'`]/.test(text) && !/["'`](?:darwin|linux|aix|freebsd|openbsd|sunos)["'`]/.test(text)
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
