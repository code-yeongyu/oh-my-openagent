// Historical facts planner from v5.1.206 and v5.1.207. Both tags produce the same body.
// SHA-256 of the body: 4de635f97355c452d829b99213b7cfec5626b9b957b10580d7d861fdb3ae8a5d
// Rebuild either body from the repository root with Bun 1.5.0:
// tag=v5.1.206
// dir=$(mktemp -d)
// git archive "$tag" packages/memory-core packages/utils | tar -x -C "$dir"
// (cd "$dir" && mkdir -p node_modules/@oh-my-opencode && ln -s ../../packages/utils node_modules/@oh-my-opencode/utils &&
//   echo 'export { planFactsMutation } from "./packages/memory-core/src/facts/mutation-plan"' > entry.ts &&
//   bun build entry.ts --target=bun --outfile=planner.mjs)
// sha256sum "$dir/planner.mjs"
// @bun
// packages/memory-core/src/facts/mutation-plan.ts
import { createHash as createHash3 } from "crypto";

// packages/memory-core/src/fs/resilient.ts
import * as fsSync from "fs";
import * as fsp from "fs/promises";

// packages/memory-core/src/fs/retry.ts
var EINTR_RETRY_CAP = 128;
function fsErrorCode(error) {
  if (!(error instanceof Error) || !("code" in error))
    return;
  return typeof error.code === "string" ? error.code : undefined;
}
async function retryOnEintr(operation) {
  for (let attempt = 0;; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (fsErrorCode(error) !== "EINTR" || attempt >= EINTR_RETRY_CAP)
        throw error;
    }
  }
}
function retryOnEintrSync(operation) {
  for (let attempt = 0;; attempt += 1) {
    try {
      return operation();
    } catch (error) {
      if (fsErrorCode(error) !== "EINTR" || attempt >= EINTR_RETRY_CAP)
        throw error;
    }
  }
}

// packages/memory-core/src/fs/rename-contention.ts
var CONTENTION_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

// packages/memory-core/src/fs/resilient.ts
function isFunction(value) {
  return typeof value === "function";
}
function withAsyncRetry(operation) {
  return (...args) => retryOnEintr(async () => operation(...args));
}
function withSyncRetry(operation) {
  return (...args) => retryOnEintrSync(() => operation(...args));
}
function resilientNamespace(namespace, kind) {
  const wrapFunction = kind === "async" ? withAsyncRetry : withSyncRetry;
  const cache = new Map;
  return new Proxy(namespace, {
    get(target, property) {
      if (cache.has(property))
        return cache.get(property);
      const value = Reflect.get(target, property);
      if (!isFunction(value))
        return value;
      const wrapped = wrapFunction(value);
      const native = Reflect.get(value, "native");
      if (isFunction(native))
        Object.assign(wrapped, { native: wrapFunction(native) });
      cache.set(property, wrapped);
      return wrapped;
    }
  });
}
var IDEMPOTENT_HANDLE_METHODS = new Set(["stat", "sync", "datasync", "chmod", "chown", "utimes", "truncate"]);
var promises = resilientNamespace(fsp, "async");
var sync = resilientNamespace(fsSync, "sync");
var {
  access,
  copyFile,
  cp,
  link,
  lstat,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  realpath,
  rm,
  rmdir,
  stat,
  statfs,
  unlink
} = promises;
var {
  accessSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync: renameSync2,
  rmSync,
  statSync: statSync2,
  unlinkSync,
  writeSync
} = sync;
var { chmod } = promises;
var { chmodSync } = sync;
function existsSync(path) {
  try {
    retryOnEintrSync(() => fsSync.statSync(path));
    return true;
  } catch {
    return false;
  }
}

// packages/memory-core/src/facts/mutation-plan.ts
import { join as join4 } from "path";

// packages/memory-core/src/agreements/ledger-file.ts
import { join as join3, resolve as resolve2 } from "path";

// packages/memory-core/src/memfs/hooks-commit-msg.ts
var COMMIT_MSG_HOOK_SCRIPT = String.raw`#!/bin/sh
# Refuse a hand-written claim receipt header in memory notes. Installed by omo memory-core; regenerated on startup.
grep -q '^Omo-Writer: memory-tool$' "$1" && exit 0
if ! git rev-parse --git-dir >/dev/null 2>&1; then
  printf 'memory commit-msg: cannot scan staged changes (not inside a git repository); refusing commit\n' >&2
  exit 1
fi
staged_diff=$(git diff --cached -U0 --no-color --no-ext-diff 2>/dev/null) || {
  printf 'memory commit-msg: cannot read staged changes for claim receipt validation; refusing commit\n' >&2
  exit 1
}
if [ -n "$staged_diff" ] && printf '%s\n' "$staged_diff" | grep -q -i -E '^\+[[:space:]]*["'"'"']?provenance["'"'"']?[[:space:]]*:'; then
  echo "Claim receipt validation failed:"
  echo "  the provenance header is a claim receipt only the memory tool writes; remove that line (or save the note with the memory tool)"
  exit 1
fi
exit 0
`;

// packages/memory-core/src/git/config-lock.ts
var mutationQueues = new Map;
// packages/memory-core/src/git/errors.ts
class GitError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = new.target.name;
  }
}
// packages/memory-core/src/git/exec-environment.ts
var REPOSITORY_LOCAL_GIT_ENV = new Set([
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_CONFIG",
  "GIT_OBJECT_DIRECTORY",
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_IMPLICIT_WORK_TREE",
  "GIT_GRAFT_FILE",
  "GIT_NO_REPLACE_OBJECTS",
  "GIT_REPLACE_REF_BASE",
  "GIT_PREFIX",
  "GIT_SHALLOW_FILE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_NAMESPACE"
]);
// packages/memory-core/src/identity/resolve.ts
var FALLBACK_SLUG = "agent";
var MAX_SLUG_LENGTH = 40;
function foldLatin(input) {
  return input.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}
function sanitizeToSlug(input) {
  const dashed = foldLatin(input).replace(/[^\p{L}\p{M}\p{N}]+/gu, "-").normalize("NFC");
  const collapsed = dashed.replace(/-{2,}/g, "-").replace(/^-+|-+$/g, "");
  const capped = Array.from(collapsed).slice(0, MAX_SLUG_LENGTH).join("").replace(/-+$/g, "");
  return capped === "" ? FALLBACK_SLUG : capped;
}
// packages/memory-core/src/locks/os-file-lock.ts
import { constants as osConstants } from "os";
var errnos = osConstants.errno;

// packages/memory-core/src/git/local-filesystem.ts
var LINUX_LOCAL_FILESYSTEMS = new Set([
  61267,
  1481003842,
  2435016766,
  16914836,
  4076150800,
  801189825,
  2035054128,
  3393526350
]);

// packages/memory-core/src/git/win32-executable.ts
import { win32 } from "path";
var DRIVE_ABSOLUTE = /^[A-Za-z]:[\\/]/;
var UNC = /^[\\/]{2}[^\\/]+[\\/][^\\/]+/;
function isFullyQualifiedWin32(path) {
  return DRIVE_ABSOLUTE.test(path) || UNC.test(path);
}
var SYSTEM_TOOLS = {
  reg: ["System32", "reg.exe"],
  taskkill: ["System32", "taskkill.exe"],
  "powershell.exe": ["System32", "WindowsPowerShell", "v1.0", "powershell.exe"],
  powershell: ["System32", "WindowsPowerShell", "v1.0", "powershell.exe"]
};
function systemCommand(name, environment = process.env, platform = process.platform) {
  if (platform !== "win32")
    return name;
  const parts = SYSTEM_TOOLS[name];
  const systemRoot = Object.entries(environment).find(([key]) => key.toLowerCase() === "systemroot")?.[1]?.trim();
  if (parts === undefined || systemRoot === undefined || !isFullyQualifiedWin32(systemRoot))
    return null;
  return win32.join(systemRoot, ...parts);
}
// packages/memory-core/src/git/path-state.ts
var INDEX_MODES = new Set(["100644", "100755"]);
// packages/memory-core/src/git/porcelain.ts
var DIRTY_PARENT_DETAIL_MAX_CHARS = 400;
function describeDirtyParent(porcelain) {
  const listing = porcelain.split(/\r?\n/).filter(Boolean).join("; ");
  const detail = `memory repository has uncommitted changes: ${listing}`;
  return detail.length <= DIRTY_PARENT_DETAIL_MAX_CHARS ? detail : `${detail.slice(0, DIRTY_PARENT_DETAIL_MAX_CHARS - 3)}...`;
}
// packages/memory-core/src/locks/process-identity.ts
import { execFile } from "child_process";

// packages/memory-core/src/locks/process-start-time.ts
var PROC_PIDTBSDINFO = 3;
var PROC_BSDINFO_SIZE = 136;
var START_TVSEC_OFFSET = 120;
var procPidInfoLookup = null;
async function openProcPidInfo() {
  if (process.platform !== "darwin")
    return null;
  try {
    const { dlopen, FFIType } = await import("bun:ffi");
    const library = dlopen("/usr/lib/libSystem.B.dylib", {
      proc_pidinfo: {
        args: [FFIType.i32, FFIType.i32, FFIType.u64, FFIType.ptr, FFIType.i32],
        returns: FFIType.i32
      }
    });
    return (pid, flavor, arg, buffer, size) => Number(library.symbols.proc_pidinfo(pid, flavor, arg, buffer, size));
  } catch {
    return null;
  }
}
function loadProcPidInfo() {
  procPidInfoLookup ??= openProcPidInfo();
  return procPidInfoLookup;
}
async function readDarwinProcessStartSeconds(pid) {
  if (process.platform !== "darwin")
    return null;
  if (!Number.isSafeInteger(pid) || pid <= 0)
    return null;
  const procPidInfo = await loadProcPidInfo();
  if (procPidInfo === null)
    return null;
  const buffer = new Uint8Array(PROC_BSDINFO_SIZE);
  let written = 0;
  try {
    written = procPidInfo(pid, PROC_PIDTBSDINFO, 0n, buffer, PROC_BSDINFO_SIZE);
  } catch {
    return null;
  }
  if (written !== PROC_BSDINFO_SIZE)
    return null;
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const startSeconds = Number(view.getBigUint64(START_TVSEC_OFFSET, true));
  return startSeconds > 0 ? startSeconds : null;
}
var PROCESS_QUERY_LIMITED_INFORMATION = 4096;
var kernel32Lookup = null;
async function openKernel32() {
  if (process.platform !== "win32")
    return null;
  try {
    const { dlopen, FFIType } = await import("bun:ffi");
    const library = dlopen("kernel32.dll", {
      OpenProcess: { args: [FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.ptr },
      GetProcessTimes: {
        args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr],
        returns: FFIType.i32
      },
      CloseHandle: { args: [FFIType.ptr], returns: FFIType.i32 }
    });
    return library.symbols;
  } catch {
    return null;
  }
}
async function readWin32ProcessCreationFiletime(pid) {
  if (process.platform !== "win32")
    return null;
  if (!Number.isSafeInteger(pid) || pid <= 0)
    return null;
  kernel32Lookup ??= openKernel32();
  const kernel32 = await kernel32Lookup;
  if (kernel32 === null)
    return null;
  const handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
  if (handle === null || handle === 0 || handle === 0n)
    return null;
  try {
    const creation = new BigUint64Array(1);
    const ok = kernel32.GetProcessTimes(handle, creation, new BigUint64Array(1), new BigUint64Array(1), new BigUint64Array(1));
    const filetime = creation[0] ?? 0n;
    return ok === 0 || filetime === 0n ? null : filetime;
  } finally {
    kernel32.CloseHandle(handle);
  }
}

// packages/memory-core/src/locks/process-identity.ts
function errorCode2(error) {
  if (!(error instanceof Error) || !("code" in error))
    return;
  return typeof error.code === "string" ? error.code : undefined;
}
async function execFileText(command, args, env) {
  return await new Promise((resolve) => {
    execFile(command, args, { encoding: "utf8", timeout: 2000, windowsHide: true, env }, (error, stdout) => {
      if (error !== null) {
        resolve(null);
        return;
      }
      const value = stdout.trim();
      resolve(value.length > 0 ? value : null);
    });
  });
}
async function readLinuxStartIdentity(pid) {
  try {
    const stat = await readFile(`/proc/${pid}/stat`, "utf8");
    const commandEnd = stat.lastIndexOf(")");
    if (commandEnd < 0)
      return null;
    const fieldsAfterCommand = stat.slice(commandEnd + 2).trim().split(/\s+/);
    const startTicks = fieldsAfterCommand[19];
    return startTicks === undefined ? null : `linux-proc-start-ticks:${startTicks}`;
  } catch {
    return null;
  }
}
async function readWin32StartIdentity(pid) {
  if (getPidLiveness(pid) === "dead")
    return null;
  const creationFiletime = await readWin32ProcessCreationFiletime(pid);
  if (creationFiletime !== null)
    return `win32-creation-filetime:${creationFiletime}`;
  const powershell = systemCommand("powershell.exe");
  if (powershell === null)
    return null;
  const value = await execFileText(powershell, [
    "-NoProfile",
    "-Command",
    `(Get-Process -Id ${pid} -ErrorAction SilentlyContinue).StartTime.ToUniversalTime().ToString('o')`
  ]);
  return value === null ? null : `win32-creation-date:${value}`;
}
function createProcessStartIdentityReader(read, ownPid) {
  let ownIdentity;
  return (pid) => {
    if (pid !== ownPid)
      return read(pid);
    ownIdentity ??= read(pid).then((identity) => {
      if (identity === null)
        ownIdentity = undefined;
      return identity;
    }, (error) => {
      ownIdentity = undefined;
      throw error;
    });
    return ownIdentity;
  };
}
var getProcessStartIdentity = createProcessStartIdentityReader(readProcessStartIdentity, process.pid);
async function readProcessStartIdentity(pid) {
  if (process.platform === "linux")
    return await readLinuxStartIdentity(pid);
  if (process.platform === "darwin" || process.platform === "freebsd") {
    if (getPidLiveness(pid) === "dead")
      return null;
    const startSeconds = await readDarwinProcessStartSeconds(pid);
    if (startSeconds !== null)
      return `proc-start-epoch:${startSeconds}`;
    return await readPsLstartIdentity(pid);
  }
  if (process.platform === "win32")
    return await readWin32StartIdentity(pid);
  return null;
}
async function readPsLstartIdentity(pid, exec = execFileText) {
  const env = { ...process.env, TZ: "UTC", LC_ALL: "C", LANG: "C" };
  const value = await exec("/bin/ps", ["-o", "lstart=", "-p", String(pid)], env);
  return value === null ? null : `ps-lstart-utc:${value.replace(/\s+/g, " ")}`;
}
var MAX_POSIX_ZONE_OFFSET_MS = (25 * 3600 - 1) * 1000;
function getPidLiveness(pid) {
  try {
    process.kill(pid, 0);
    return "alive";
  } catch (error) {
    const code = errorCode2(error);
    if (code === "ESRCH")
      return "dead";
    if (code === "EPERM")
      return "alive";
    return "unknown";
  }
}

// packages/memory-core/src/locks/proven-dead-takeovers.ts
var provenDeadTakeovers = new Map;

// packages/memory-core/src/locks/candidate-sweep.ts
var CANDIDATE_STALE_AGE_MS = 60 * 60 * 1000;
var knownLeakedCandidates = new Set;

// packages/memory-core/src/locks/sweep-memo.ts
var LOCK_DIRECTORY_SWEEP_INTERVAL_MS = 10 * 60 * 1000;
var sweptLockDirectories = new Map;

// packages/memory-core/src/locks/publish.ts
var LINK_FALLBACK_ERRORS = new Set(["EACCES", "EPERM", "ENOTSUP"]);
// packages/memory-core/src/locks/counting-lease.ts
var publishing = Promise.resolve();
// packages/memory-core/src/git/repo-lock-sweep.ts
function envSettleOverride() {
  const raw = process.env.OMO_TEST_GIT_LOCK_SETTLE_MS;
  if (raw === undefined)
    return;
  const parsed = Number.parseInt(raw, 10);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : undefined;
}
var GIT_LOCK_SETTLE_MS = envSettleOverride() ?? 300;

// packages/memory-core/src/sync/redact.ts
var SECRET_VALUE_TAIL = `[^\\s"'<>,}\\])]`;
var VALUE_END = `(?![^\\s"'<>,}\\])])`;
var REFERENCE_TOKEN = [
  "process\\.env\\.[A-Za-z_][A-Za-z0-9_]*",
  "os\\.environ(?:\\.get\\(|\\[)?",
  "env\\.[A-Za-z_][A-Za-z0-9_]*",
  "\\$\\{[A-Za-z_][A-Za-z0-9_]*\\}",
  "\\$[A-Za-z_][A-Za-z0-9_]*",
  "\\{\\{[^}\\n]*\\}\\}",
  "\\[(?:redacted|filtered)\\]",
  "(?:redacted|filtered)",
  "(?:bearer|changeme|placeholder|example|none|null|undefined|true|false)"
].join("|");
var REFERENCE_VALUE = `(?!(?:${REFERENCE_TOKEN})${VALUE_END})`;
var quotedValue = (quote, minLength) => `${quote}(?!(?:${REFERENCE_TOKEN})${quote})(?=[^\\s<${quote}])(?:\\\\[^\\r\\n]|[^${quote}\\\\\\r\\n]){${minLength},256}${quote}`;
var KEY_CLOSING_QUOTE = `["']?`;
var assignedValue = (minLength) => `(?:${quotedValue('"', minLength)}|${quotedValue("'", minLength)}|["']${REFERENCE_VALUE}${SECRET_VALUE_TAIL}{${Math.max(1, minLength - 1)},256}|${REFERENCE_VALUE}${SECRET_VALUE_TAIL}{${minLength},256})`;
var SECRET_PATTERN_SOURCES = [
  ["aws_access_key", "\\bAKIA[0-9A-Z]{16}\\b", ""],
  [
    "credential_assignment",
    `\\b(?:bearer|token|api[_-]?key|secret|password|passwd|pwd)${KEY_CLOSING_QUOTE}\\s*[=:]\\s*${assignedValue(1)}`,
    "i"
  ],
  ["authorization_header", `\\bAuthorization\\s*:\\s*Bearer\\s+${REFERENCE_VALUE}${SECRET_VALUE_TAIL}{1,256}`, "i"],
  ["openai_key", "\\bsk-(?:proj-)?[-_A-Za-z0-9]+\\b", ""],
  ["vendor_token", "\\b(?:ghp|github_pat|glpat|xox[baprs])[-_][-_A-Za-z0-9]+\\b", ""]
];
var SPLIT_CREDENTIAL_ASSIGNMENT_SOURCE = `(?:a\\s*u\\s*t\\s*h\\s*o\\s*r\\s*i\\s*z\\s*a\\s*t\\s*i\\s*o\\s*n|p\\s*a\\s*s\\s*s\\s*w\\s*(?:o\\s*r\\s*)?d|s\\s*e\\s*c\\s*r\\s*e\\s*t|t\\s*o\\s*k\\s*e\\s*n|a\\s*p\\s*i\\s*[_-]?\\s*k\\s*e\\s*y)${KEY_CLOSING_QUOTE}\\s*[:=]\\s*${assignedValue(6)}`;

// packages/memory-core/src/git/repo-head.ts
var files = new Map;

// packages/memory-core/src/git/worktree-mutation-queue.ts
var worktreeMutationQueues = new Map;

// packages/memory-core/src/git/worktree-swap-debris.ts
var UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
var MOVED_NAME = new RegExp(`^\\.(.+)\\.omo-moved-(\\d+)-${UUID}$`);
var RESERVED_NAME = new RegExp(`^\\.(.+)\\.omo-reserved-(\\d+)-${UUID}$`);
var TEMPORARY_NAME = new RegExp(`^\\.(.+)\\.omo-(\\d+)-${UUID}$`);
var MARKER_CONTENT = new RegExp(`^${UUID}$`);
var waitsForProcess = ({ reason }) => reason === "owner-alive" || reason === "repo-in-use";
var KEPT_REASON_TEXT = {
  "owner-alive": "the memory write that made it may still be running",
  "repo-in-use": "another process is working in the memory repository, or that could not be ruled out",
  "owner-unknown": "no process could be named as its owner on this host; remove it if no omo session is writing memory",
  ambiguous: "several interrupted copies of the same file differ and none matches what git has",
  "content-not-in-git": "its content is not in git and differs from the file now in place",
  "target-occupied": "something other than a regular file is in its place",
  "not-swap-debris": "it holds more than an interrupted write leaves behind"
};
function describeKept({ path, reason, pids }) {
  const processes = pids?.length ? ` (pid ${pids.join(", ")})` : "";
  return `- ${path}: ${KEPT_REASON_TEXT[reason]}${processes}`;
}

class StrandedWorktreeSwapError extends GitError {
  kept;
  paths;
  waiting;
  constructor(kept) {
    const waiting = kept.filter(waitsForProcess);
    const manual = kept.filter((artifact) => !waitsForProcess(artifact));
    super([
      "An interrupted memory write left file(s) in the memory repository, kept so that no memory content is lost.",
      ...waiting.length ? [
        "Left for the process that may still own them; the next memory write settles them once it exits:",
        ...waiting.map(describeKept)
      ] : [],
      ...manual.length ? [
        "Need a person to decide: move each back to the file it was renamed from if that file is missing,",
        "or delete it if it is a copy you do not need, then retry the memory write:",
        ...manual.map(describeKept)
      ] : []
    ].join(`
`));
    this.kept = kept;
    this.paths = kept.map(({ path }) => path);
    this.waiting = !manual.length;
  }
}
// packages/memory-core/src/sync/mirror.ts
var CONFIG_KEY = "omo.memoryRepository.url";
var LOG_NAME = "memory-repository-push.log";
var SYNC_PUSH_ENV = "OMO_MEMORY_PUSH_SYNC";
var PUSH_LOG_MAX_LINES = 1000;
var BRANCH = "main";
function getPostCommitHookScript() {
  return `#!/bin/sh
# Push memory commits to the configured memory-repository mirror.
# Installed by omo memory-core. Do not edit by hand - regenerated on startup.
url=$(git config --local --get ${CONFIG_KEY} 2>/dev/null)
[ -z "$url" ] && exit 0

branch=$(git symbolic-ref --quiet --short HEAD 2>/dev/null) || exit 0
[ -z "$branch" ] && exit 0
[ "$branch" != "${BRANCH}" ] && exit 0

log="$(git rev-parse --git-dir)/${LOG_NAME}"

push_to_mirror() {
  {
    printf '\\n--- %s %s on %s ---\\n' "$(date '+%Y-%m-%dT%H:%M:%S')" "$(git rev-parse --short HEAD)" "$branch"
    git push --quiet "$url" "$branch:$branch" 2>&1
    echo "exit=$?"
  } >> "$log" 2>&1
  # A concurrent push's append can be lost to the trim; the log is diagnostics only.
  if [ $(( $(wc -l < "$log") )) -gt ${PUSH_LOG_MAX_LINES} ]; then
    tail -n ${PUSH_LOG_MAX_LINES} "$log" > "$log.tmp.$$" && mv -f "$log.tmp.$$" "$log"
  fi
}

if [ "$${SYNC_PUSH_ENV}" = "1" ]; then
  push_to_mirror
  exit 0
fi

# Detach the background push from git's stdout/stderr: a child that keeps them open makes the
# commit wait for it (omo #10199). A bare exec redirects for good; a redirect on the function
# call would make dash keep saved copies of the originals open for the whole push.
( exec </dev/null >/dev/null 2>&1; push_to_mirror ) &
exit 0
`;
}

// packages/memory-core/src/memfs/frontmatter-keys.ts
var PROVENANCE_FRONTMATTER_KEY = "provenance";
var EXPIRES_FRONTMATTER_KEY = "expires";
var MEMORY_FRONTMATTER_KEYS = [
  "description",
  "read_only",
  "limit",
  "kind",
  "aliases",
  PROVENANCE_FRONTMATTER_KEY,
  EXPIRES_FRONTMATTER_KEY
];

// packages/memory-core/src/memfs/hooks-scripts.ts
var VALUE_TAIL = `[^]"'<>,})[:space:]]`;
var BALANCED_REFERENCE = "(\\$\\{[A-Za-z_][A-Za-z0-9_]*\\}|\\{\\{[^}]*\\}\\}|\\[[A-Za-z]+\\])";
var VALUE = `([^[:space:]]${BALANCED_REFERENCE}?|${BALANCED_REFERENCE})${VALUE_TAIL}{0,255}`;
var REFERENCE_TOKEN2 = "(process\\.env\\.[A-Za-z_][A-Za-z0-9_]*|os\\.environ(\\.get\\(|\\[)?|env\\.[A-Za-z_][A-Za-z0-9_]*|" + "\\$\\{[A-Za-z_][A-Za-z0-9_]*\\}|\\$[A-Za-z_][A-Za-z0-9_]*|\\{\\{[^}]*\\}\\}|\\[(redacted|filtered)\\]|(redacted|filtered)|" + "(bearer|changeme|placeholder|example|none|null|undefined|true|false))";
var QUOTED_REFERENCE = `["']?${REFERENCE_TOKEN2}$`;
var MATCH_START = "^[^A-Za-z0-9_]?";
var spacedKey = (word) => [...word].map((letter) => `[${letter.toUpperCase()}${letter}]`).join("[[:space:]]*");
var SPLIT_KEY = [
  spacedKey("authorization"),
  `${spacedKey("passw")}[[:space:]]*(${spacedKey("or")}[[:space:]]*)?[Dd]`,
  spacedKey("secret"),
  spacedKey("token"),
  `${spacedKey("api")}[[:space:]]*[-_]?[[:space:]]*${spacedKey("key")}`
].join("|");
var HOOK_SECRET_PATTERNS = [
  { class: "aws_access_key", ere: "(^|[^A-Za-z0-9_])AKIA[0-9A-Z]{16}([^A-Za-z0-9_]|$)" },
  {
    class: "credential_assignment",
    ere: `(^|[^A-Za-z0-9_])([Bb][Ee][Aa][Rr][Ee][Rr]|[Tt][Oo][Kk][Ee][Nn]|[Aa][Pp][Ii][-_]?[Kk][Ee][Yy]|[Ss][Ee][Cc][Rr][Ee][Tt]|[Pp][Aa][Ss][Ss][Ww][Oo][Rr][Dd]|[Pp][Aa][Ss][Ss][Ww][Dd]|[Pp][Ww][Dd])["']?[[:space:]]*[=:][[:space:]]*${VALUE}`,
    exclude: `${MATCH_START}[A-Za-z_-]+["']?[[:space:]]*[=:][[:space:]]*${QUOTED_REFERENCE}`
  },
  {
    class: "authorization_header",
    ere: `(^|[^A-Za-z0-9_])[Aa][Uu][Tt][Hh][Oo][Rr][Ii][Zz][Aa][Tt][Ii][Oo][Nn][[:space:]]*:[[:space:]]*[Bb][Ee][Aa][Rr][Ee][Rr][[:space:]]+${VALUE}`,
    exclude: `${MATCH_START}authorization[[:space:]]*:[[:space:]]*bearer[[:space:]]+([]"'<>,})]|${REFERENCE_TOKEN2}$)`
  },
  { class: "openai_key", ere: "(^|[^A-Za-z0-9_])sk-(proj-)?[-_A-Za-z0-9]+([^A-Za-z0-9_-]|$)" },
  {
    class: "vendor_token",
    ere: "(^|[^A-Za-z0-9_])(ghp|github_pat|glpat|xox[baprs])[-_][-_A-Za-z0-9]+([^A-Za-z0-9_-]|$)"
  },
  {
    class: "split_credential_assignment",
    ere: `(${SPLIT_KEY})[[:space:]]*[=:][[:space:]]*${VALUE}`,
    exclude: `^[A-Za-z_[:space:]-]+[=:][[:space:]]*(${QUOTED_REFERENCE}|[^[:space:]]{1,5}$)`
  }
];
var shellWord = (expression) => `'${expression.replaceAll("'", "'\\''")}'`;
var SECRET_SCAN_LINES = HOOK_SECRET_PATTERNS.map(({ class: patternClass, ere, exclude }) => [
  exclude === undefined ? `      if printf '%s' "$blob" | grep -E -q -e ${shellWord(ere)}; then` : `      if printf '%s' "$blob" | grep -E -o -e ${shellWord(ere)} | grep -E -v -i -e ${shellWord(exclude)} | grep -q .; then`,
  `        printf 'memory pre-commit: %s contains secret-like content (${patternClass})\\n' "$p"`,
  "      fi"
].join(`
`)).join(`
`);
var PRE_COMMIT_HOOK_SCRIPT = `#!/bin/sh
# Validate frontmatter in staged memory .md files.
# Installed by omo memory-core. Do not edit by hand - regenerated on startup.

ALL_KNOWN_KEYS="${MEMORY_FRONTMATTER_KEYS.join(" ")}"
TAB=$(printf '\\t')

fail_scan() {
  printf 'memory pre-commit: %s; refusing commit\\n' "$1" >&2
  exit 1
}

fm_value() {
  closing=$(printf '%s\\n' "$1" | tail -n +2 | grep -n '^---$' | head -1 | cut -d: -f1)
  [ -z "$closing" ] && return 0
  printf '%s\\n' "$1" | tail -n +2 | head -n $((closing - 1)) |
    grep "^$2:" | head -1 | cut -d: -f2- | sed 's/^ *//;s/ *$//'
}

check_plain_scalar() {
  case "$3" in
    \\"*|\\'*|"") return 0 ;;
    *": "*|*":"|*" #"*|"#"*|"["*|"]"*|"{"*|"}"*|"&"*|"*"*|"!"*|"|"*|">"*|"%"*|"@"*|"\\\`"*|","*|"?"*|"-"|"- "*)
      printf "  %s: '%s' is not a safe YAML plain scalar (quote it, or remove ': ' and ' #'): %s\\n" "$1" "$2" "$3"
      ;;
  esac
}

check_keys() {
  printf '%s\\n' "$3" | while IFS= read -r line; do
    [ -z "$line" ] && continue
    case "$line" in " "*|"$TAB"*) continue ;; esac

    key=$(printf '%s\\n' "$line" | cut -d: -f1 | tr -d ' ')
    value=$(printf '%s\\n' "$line" | cut -d: -f2- | sed 's/^ *//;s/ *$//')

    if [ "$4" != skill ]; then
      known=false
      for k in $ALL_KNOWN_KEYS; do
        [ "$key" = "$k" ] && known=true && break
      done
      if [ "$known" = false ]; then
        printf "  %s: unknown frontmatter key '%s' (allowed: %s)\\n" "$1" "$key" "$ALL_KNOWN_KEYS"
        continue
      fi
    fi

    if [ "$key" != description ] && [ "$key" != aliases ] && [ "$key" != read_only ]; then
      check_plain_scalar "$1" "$key" "$value"
    fi

    if [ "$key" = read_only ]; then
      if [ -n "$2" ]; then
        [ "$value" != "$(fm_value "$2" read_only)" ] &&
          printf "  %s: 'read_only' is a protected field and cannot be changed by the agent\\n" "$1"
      else
        printf "  %s: 'read_only' is a protected field and cannot be set by the agent\\n" "$1"
      fi
    fi

    if [ "$key" = description ]; then
      case "$value" in
        "") printf "  %s: 'description' must not be empty\\n" "$1" ;;
        [\\>\\|]*) printf "  %s: 'description' must be a non-empty single line\\n" "$1" ;;
        *) check_plain_scalar "$1" description "$value" ;;
      esac
    fi
  done
}

check_file() {
  file="$1"
  policy="\${2:-contract}"
  staged=$(git show ":$file" 2>/dev/null) || {
    printf '  %s: staged file could not be read for frontmatter validation\\n' "$file"
    return 0
  }

  if [ "$(printf '%s\\n' "$staged" | head -1)" != "---" ]; then
    printf '  %s: missing frontmatter (must start with ---)\\n' "$file"
    return 0
  fi

  closing_line=$(printf '%s\\n' "$staged" | tail -n +2 | grep -n '^---$' | head -1 | cut -d: -f1)
  if [ -z "$closing_line" ]; then
    printf '  %s: frontmatter opened but never closed (missing closing ---)\\n' "$file"
    return 0
  fi

  head_content=$(git show "HEAD:$file" 2>/dev/null || true)
  if [ -n "$head_content" ] && [ "$(fm_value "$head_content" read_only)" = "true" ]; then
    printf '  %s: file is read_only and cannot be modified\\n' "$file"
    return 0
  fi

  frontmatter=$(printf '%s\\n' "$staged" | tail -n +2 | head -n $((closing_line - 1)))
  check_keys "$file" "$head_content" "$frontmatter" "$policy"

  if ! printf '%s\\n' "$frontmatter" | grep -q '^description:'; then
    printf "  %s: missing required field 'description'\\n" "$file"
  fi

  if [ -n "$head_content" ] && [ -n "$(fm_value "$head_content" read_only)" ] &&
    [ -z "$(fm_value "$staged" read_only)" ]; then
    printf "  %s: 'read_only' is a protected field and cannot be removed by the agent\\n" "$file"
  fi
}

check_read_only() {
  if [ "$(fm_value "$(git show "HEAD:$1" 2>/dev/null)" read_only)" = "true" ]; then
    printf '  %s: file is read_only and cannot be modified\\n' "$1"
  fi
}

git rev-parse --git-dir >/dev/null 2>&1 || fail_scan "cannot scan staged changes (not in a git repository)"
staged_names=$(git -c core.quotePath=false diff --cached --name-only --diff-filter=ACMR 2>/dev/null) ||
  fail_scan "cannot list staged files"

errors=""
if [ -n "$staged_names" ]; then
  errors=$(
    printf '%s\\n' "$staged_names" |
      grep -E '^(memory/)?skills/[^/]+\\.md$' |
      while IFS= read -r skill_file; do
        printf '  %s: invalid skill path (skills must be folders). Use skills/<name>/SKILL.md\\n' "$skill_file"
      done

    printf '%s\\n' "$staged_names" |
      grep -E '^(memory/)?(system|reference|people)/.*\\.md$' |
      while IFS= read -r file; do
        check_file "$file" contract
      done

    printf '%s\\n' "$staged_names" |
      grep -E '^(memory/)?skills/.+/SKILL\\.md$' |
      while IFS= read -r file; do
        check_file "$file" skill
      done

    printf '%s\\n' "$staged_names" |
      grep '\\.md$' | grep -vE '^(memory/)?((system|reference|people)/|skills/.+/SKILL\\.md$)' |
      while IFS= read -r file; do
        check_read_only "$file"
      done
  )
fi

if [ -n "$errors" ]; then
  echo "Frontmatter validation failed:"
  printf '%s\\n' "$errors"
  exit 1
fi

staged_raw=$(git diff --cached --no-renames --diff-filter=AMT --raw --no-abbrev 2>/dev/null) ||
  fail_scan "cannot read staged changes for secret screening"

secret_failed=""
if [ -n "$staged_raw" ]; then
  secret_failed=$(
    printf '%s\\n' "$staged_raw" |
      while IFS= read -r line; do
        meta=\${line%%"$TAB"*}
        p=\${line#*"$TAB"}
        set -- $meta
        [ "$2" = "160000" ] && continue
        blob=$(git cat-file blob "$4" 2>/dev/null) || {
          printf 'memory pre-commit: %s could not be read for secret screening\\n' "$p"
          continue
        }
${SECRET_SCAN_LINES}
      done
  )
fi
if [ -n "$secret_failed" ]; then
  printf '%s\\n' "$secret_failed"
  exit 1
fi

exit 0
`;
var POST_COMMIT_HOOK_SCRIPT = getPostCommitHookScript();
// packages/memory-core/src/memfs/hooks.ts
var OMO_HOOK_HEADERS = new Set([
  "# Installed by omo memory-core. Do not edit by hand - regenerated on startup.",
  "# Refuse a hand-written claim receipt header in memory notes. Installed by omo memory-core; regenerated on startup."
]);
// packages/memory-core/src/memfs/frontmatter-scalar.ts
var FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/;
var PLAIN_UNSAFE_LEAD_RE = /^[-?:,[\]{}#&*!|>'"%@`]/;
var CONTROL_OR_TAB_RE = /[\u0000-\u001f\u007f]/;
var CORE_SCHEMA_SPECIAL_RE = /^(?:true|True|TRUE|false|False|FALSE|null|Null|NULL|~)$/;
var CORE_SCHEMA_NUMBER_RE = /^(?:0o[0-7]+|0x[0-9a-fA-F]+|[-+]?(?:\.[0-9]+|[0-9]+(?:\.[0-9]*)?)(?:[eE][-+]?[0-9]+)?|[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))$/;
var DOUBLE_QUOTED_JSON_RE = /^"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"$/;
var SINGLE_QUOTED_RE = /^'(?:[^']|'')*'$/;
function isQuotedScalarSource(raw) {
  return raw.length >= 2 && (raw.startsWith('"') || raw.startsWith("'"));
}
function decodeQuotedScalar(raw) {
  if (DOUBLE_QUOTED_JSON_RE.test(raw)) {
    try {
      const value = JSON.parse(raw);
      return typeof value === "string" ? value : undefined;
    } catch {
      return;
    }
  }
  if (SINGLE_QUOTED_RE.test(raw))
    return raw.slice(1, -1).replace(/''/g, "'");
  return;
}
function decodeStringArray(raw) {
  if (!raw.startsWith("["))
    return;
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    return;
  }
  if (!Array.isArray(value))
    return;
  return value.every((item) => typeof item === "string") ? value : undefined;
}
function isPlainSafeScalar(value) {
  if (value.length === 0 || value !== value.trim())
    return false;
  if (CONTROL_OR_TAB_RE.test(value) || PLAIN_UNSAFE_LEAD_RE.test(value))
    return false;
  if (value.includes(": ") || value.endsWith(":") || value.includes(" #"))
    return false;
  return !CORE_SCHEMA_SPECIAL_RE.test(value) && !CORE_SCHEMA_NUMBER_RE.test(value);
}
function renderStringScalar(value) {
  return isPlainSafeScalar(value) ? value : JSON.stringify(value);
}
function decodeScalarSource(raw) {
  return decodeQuotedScalar(raw) ?? raw;
}
function isCanonicalScalarSource(raw) {
  if (isQuotedScalarSource(raw))
    return decodeQuotedScalar(raw) !== undefined;
  if (raw.startsWith("["))
    return decodeStringArray(raw) !== undefined;
  return isPlainSafeScalar(raw) || CORE_SCHEMA_SPECIAL_RE.test(raw) || CORE_SCHEMA_NUMBER_RE.test(raw);
}
function renderRawScalar(raw) {
  return isCanonicalScalarSource(raw) ? raw : JSON.stringify(raw);
}

// packages/memory-core/src/memfs/lookalike-text.ts
var CONFUSABLES = {
  "\u0430": "a",
  "\u0435": "e",
  "\u043E": "o",
  "\u0440": "p",
  "\u0441": "c",
  "\u0443": "y",
  "\u0445": "x",
  "\u0456": "i",
  "\u0458": "j",
  "\u0455": "s",
  "\u0501": "d",
  "\u051B": "q",
  "\u051D": "w",
  "\u04CF": "l",
  "\u0410": "a",
  "\u0415": "e",
  "\u041E": "o",
  "\u0420": "p",
  "\u0421": "c",
  "\u0425": "x",
  "\u0406": "i",
  "\u0408": "j",
  "\u0405": "s",
  "\u041A": "k",
  "\u041C": "m",
  "\u041D": "h",
  "\u0422": "t",
  "\u0412": "b",
  "\u03B1": "a",
  "\u03B5": "e",
  "\u03BF": "o",
  "\u03C1": "p",
  "\u03C4": "t",
  "\u03C5": "u",
  "\u03BD": "v",
  "\u03BA": "k",
  "\u03B9": "i",
  "\u039F": "o",
  "\u0391": "a",
  "\u0392": "b",
  "\u0395": "e",
  "\u0397": "h",
  "\u0399": "i",
  "\u039A": "k",
  "\u039C": "m",
  "\u039D": "n",
  "\u03A1": "p",
  "\u03A4": "t",
  "\u03A5": "y",
  "\u03A7": "x",
  "\u0131": "i",
  "\u0130": "i"
};
var INVISIBLE = /[\p{Default_Ignorable_Code_Point}\p{Mn}]/gu;
var CONFUSABLE = new RegExp(`[${Object.keys(CONFUSABLES).join("")}]`, "gu");
function lookAlikeSkeleton(text) {
  return text.normalize("NFKC").replace(INVISIBLE, "").replace(CONFUSABLE, (letter) => CONFUSABLES[letter] ?? letter).toLowerCase();
}

// packages/memory-core/src/memfs/frontmatter-entries.ts
function frontmatterEntries(frontmatterText) {
  const entries = [];
  for (const line of frontmatterText.split(/\r?\n/)) {
    const idx = line.indexOf(":");
    if (idx <= 0)
      continue;
    entries.push({ key: line.slice(0, idx).trim(), value: line.slice(idx + 1).trim(), line });
  }
  return entries;
}
function normalizedFrontmatterKey(key) {
  return lookAlikeSkeleton(key).replace(/^["']+|["']+$/g, "").trim();
}

// packages/memory-core/src/memfs/frontmatter-validation.ts
var HEADER_LINE_RE = /^([A-Za-z0-9_-]+):(?:[ \t]+(.*?))?[ \t]*$/;
function describeHeaderGrammarViolation(headerText) {
  const seen = new Set;
  let description;
  for (const line of headerText.split(`
`)) {
    if (line.trim().length === 0)
      continue;
    if (/^[ \t]/.test(line))
      return `indented continuation lines are not allowed (single-line scalars only): ${line.trim()}`;
    if (line.startsWith("#"))
      return `comment lines are not allowed in frontmatter: ${line}`;
    const parsed = HEADER_LINE_RE.exec(line);
    if (parsed === null)
      return `not a 'key: value' line: ${line}`;
    const key = parsed[1] ?? "";
    const raw = parsed[2] ?? "";
    if (seen.has(key))
      return `duplicate frontmatter key '${key}'`;
    seen.add(key);
    const violation = describeValueViolation(key, raw);
    if (violation !== null)
      return violation;
    if (key === "description")
      description = decodeQuotedScalar(raw) ?? raw;
  }
  if (description === undefined)
    return "missing required field 'description'";
  if (description.trim().length === 0)
    return "'description' must not be empty";
  if (/[\r\n]/.test(description))
    return "'description' must be a single line";
  return null;
}
function describeValueViolation(key, raw) {
  if (raw.length === 0)
    return key === "description" ? "'description' must not be empty" : `'${key}' has no value`;
  if (isQuotedScalarSource(raw)) {
    return decodeQuotedScalar(raw) === undefined ? `'${key}' is not a valid quoted scalar (use JSON double quotes): ${raw}` : null;
  }
  if (raw.startsWith("[")) {
    return decodeStringArray(raw) === undefined ? `'${key}' must be a JSON array of strings: ${raw}` : null;
  }
  if (/^[>|]/.test(raw))
    return `'${key}' must be a non-empty single line`;
  const safe = key === "description" || key === "kind" ? isPlainSafeScalar(raw) : isCanonicalScalarSource(raw);
  return safe ? null : `'${key}' is not a safe YAML plain scalar (quote it, or remove ': ' and ' #'): ${raw}`;
}

// packages/memory-core/src/memfs/frontmatter.ts
class FrontmatterError extends Error {
  name = "FrontmatterError";
}
var CONTRACT_KEYS = new Set(["description", "read_only", "kind", "aliases", "limit"]);
var EXTRA_KEY_RE = /^[A-Za-z0-9_-]+$/;
var MISSING_FRONTMATTER_MESSAGE = "frontmatter: target file is missing required frontmatter";
var MISSING_DESCRIPTION_MESSAGE = "frontmatter: target file frontmatter is missing 'description'";
function parseMemoryFile(content) {
  const match = content.match(FRONTMATTER_RE);
  if (!match) {
    throw new FrontmatterError(MISSING_FRONTMATTER_MESSAGE);
  }
  const frontmatterText = match[1] ?? "";
  const body = match[2] ?? "";
  let description;
  let readOnly;
  let kind;
  let aliases;
  const extra = {};
  for (const { key, value, line } of frontmatterEntries(frontmatterText)) {
    if (key === "description") {
      description = decodeScalarSource(value);
    } else if (key === "read_only") {
      readOnly = value;
    } else if (key === "kind") {
      kind = decodeScalarSource(value);
    } else if (key === "aliases") {
      aliases = parseAliases(value, line);
    } else if (key !== "limit" && EXTRA_KEY_RE.test(key)) {
      extra[key] = value;
    }
  }
  if (!description || !description.trim()) {
    throw new FrontmatterError(MISSING_DESCRIPTION_MESSAGE);
  }
  return {
    frontmatter: {
      description,
      ...readOnly !== undefined ? { read_only: readOnly } : {},
      ...kind !== undefined ? { kind } : {},
      ...aliases !== undefined ? { aliases } : {},
      ...Object.keys(extra).length > 0 ? { extra } : {}
    },
    body
  };
}
function renderMemoryFile(frontmatter, body) {
  const description = sanitizeFrontmatterValue(frontmatter.description);
  if (!description) {
    throw new FrontmatterError("frontmatter: 'description' must not be empty");
  }
  const lines = [`description: ${renderStringScalar(description)}`];
  if (frontmatter.read_only !== undefined) {
    lines.push(`read_only: ${frontmatter.read_only}`);
  }
  if (frontmatter.kind !== undefined) {
    lines.push(`kind: ${renderStringScalar(sanitizeFrontmatterValue(frontmatter.kind))}`);
  }
  if (frontmatter.aliases !== undefined) {
    lines.push(`aliases: ${JSON.stringify(frontmatter.aliases)}`);
  }
  for (const [key, raw] of Object.entries(frontmatter.extra ?? {})) {
    if (!EXTRA_KEY_RE.test(key) || CONTRACT_KEYS.has(key)) {
      throw new FrontmatterError(`frontmatter: '${key}' is not a valid extra frontmatter key`);
    }
    lines.push(`${key}: ${renderRawScalar(sanitizeFrontmatterValue(raw))}`);
  }
  const headerText = lines.join(`
`);
  const header = `---
${headerText}
---`;
  const rendered = body ? `${header}
${body}` : `${header}
`;
  assertStrictRoundTrip(headerText, rendered, { ...frontmatter, description });
  return rendered;
}
function assertStrictRoundTrip(headerText, rendered, frontmatter) {
  const violation = describeHeaderGrammarViolation(headerText);
  if (violation !== null) {
    throw new FrontmatterError(`frontmatter: rendered header is not strict YAML: ${violation}`);
  }
  const reparsed = parseMemoryFile(rendered).frontmatter;
  const mismatches = [];
  if (reparsed.description !== frontmatter.description)
    mismatches.push("description");
  if (reparsed.read_only !== frontmatter.read_only)
    mismatches.push("read_only");
  if (frontmatter.kind !== undefined && reparsed.kind !== sanitizeFrontmatterValue(frontmatter.kind))
    mismatches.push("kind");
  if (JSON.stringify(reparsed.aliases) !== JSON.stringify(frontmatter.aliases))
    mismatches.push("aliases");
  for (const key of Object.keys(frontmatter.extra ?? {})) {
    if (reparsed.extra?.[key] === undefined)
      mismatches.push(key);
  }
  if (mismatches.length > 0) {
    throw new FrontmatterError(`frontmatter: rendered header does not round-trip (${mismatches.join(", ")})`);
  }
}
function sanitizeFrontmatterValue(value) {
  return value.replace(/\r?\n/g, " ").trim();
}
function parseAliases(value, rawLine) {
  const trimmed = value.trim();
  if (!trimmed.startsWith("[")) {
    throw new FrontmatterError(`frontmatter: 'aliases' must be a JSON array of non-empty strings (line: ${rawLine})`);
  }
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new FrontmatterError(`frontmatter: 'aliases' is not valid JSON (line: ${rawLine})`);
  }
  if (!Array.isArray(parsed)) {
    throw new FrontmatterError(`frontmatter: 'aliases' must be a JSON array, not ${typeof parsed} (line: ${rawLine})`);
  }
  for (const item of parsed) {
    if (typeof item !== "string" || item.trim() === "") {
      throw new FrontmatterError(`frontmatter: 'aliases' array must contain only non-empty strings (line: ${rawLine})`);
    }
  }
  return parsed;
}
// packages/memory-core/src/provenance/consent.ts
var CONSENT_PHRASES = {
  ko: ["\uC751", "\uB124", "\uC608", "\uC88B\uC544", "\uADF8\uB798", "\uC9C0\uC6CC", "\uC9C0\uC6CC\uC918", "\uC0AD\uC81C\uD574", "\uC0AD\uC81C\uD574\uC918", "\uC9C4\uD589\uD574"],
  en: ["yes", "ok", "okay", "do it", "go ahead", "delete it", "yes delete it"]
};
var PHRASES = new Set(Object.values(CONSENT_PHRASES).flat());

// packages/memory-core/src/provenance/claim.ts
var MAX_TRAILER_QUOTE_CHARS = 300;
var WORD_CHAR = "A-Za-z\\uAC00-\\uD7A3";
var VERIFIABLE_MESSAGE = new RegExp(`^ *(?:[${WORD_CHAR}0-9 ]|(?<=[${WORD_CHAR}])'(?=[${WORD_CHAR}]))*[${WORD_CHAR}0-9][.!]? *$`, "u");
function renderClaimReceipt(receipt) {
  switch (receipt.source) {
    case "user":
      return `user replied "${singleLine(receipt.userQuote)}" to proposal ${receipt.approves}; a record, not the user's approval`;
    case "agent":
      return receipt.downgraded === true ? "agent suggestion, not a user decision (claimed as the user's, but no matching user words)" : "agent suggestion, not a user decision";
    case "inferred":
      return "inferred, not a user decision";
  }
}
function singleLine(text) {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > MAX_TRAILER_QUOTE_CHARS ? `${line.slice(0, MAX_TRAILER_QUOTE_CHARS)}...` : line;
}
// packages/memory-core/src/tools/claim-frontmatter.ts
var MIXED_PROVENANCE = "mixed: parts of this note are not the user's recorded words";
var LEGACY_USER_PREFIX = "user said ";
function stampReceipt(previous, next, body, claim) {
  const prior = previous === undefined ? undefined : liveHeader(readHeader(previous.frontmatter));
  const reRender = previous !== undefined && previous.body === body && sameFields(previous.frontmatter, next);
  const header = claim === undefined ? reRender ? prior : editHeader(prior) : claimHeader(prior, renderClaimReceipt(claim));
  const rest = Object.fromEntries(Object.entries(next.extra ?? {}).filter(([key]) => normalizedFrontmatterKey(key) !== PROVENANCE_FRONTMATTER_KEY));
  const extra = header === undefined ? rest : { ...rest, [PROVENANCE_FRONTMATTER_KEY]: JSON.stringify(header) };
  const { extra: _extra, ...base } = next;
  return Object.keys(extra).length === 0 ? base : { ...base, extra };
}
function isLegacyUserHeader(header) {
  return header?.startsWith(LEGACY_USER_PREFIX) === true;
}
function sameFields(a, b) {
  const fields = (fm) => {
    const extra = Object.entries(fm.extra ?? {}).filter(([key]) => normalizedFrontmatterKey(key) !== PROVENANCE_FRONTMATTER_KEY);
    return JSON.stringify([
      fm.description,
      fm.read_only,
      fm.kind,
      fm.aliases,
      extra.map(([key, value]) => [key, value]).sort()
    ]);
  };
  return fields(a) === fields(b);
}
function liveHeader(header) {
  return isLegacyUserHeader(header) ? undefined : header;
}
function isUserRecord(header) {
  return header?.startsWith("user replied ") === true;
}
function editHeader(prior) {
  return isUserRecord(prior) ? MIXED_PROVENANCE : prior;
}
function claimHeader(prior, rendered) {
  if (prior === undefined || isUserRecord(prior) === isUserRecord(rendered))
    return rendered;
  return MIXED_PROVENANCE;
}
function readHeader(frontmatter) {
  const raw = frontmatter.extra?.[PROVENANCE_FRONTMATTER_KEY];
  if (raw === undefined)
    return;
  try {
    const decoded = JSON.parse(raw);
    return typeof decoded === "string" ? decoded : raw;
  } catch {
    return raw;
  }
}
// packages/memory-core/src/agreements/format.ts
import { createHash as createHash2 } from "crypto";

// packages/memory-core/src/facts/person-routing.ts
import { join as join2 } from "path";

// packages/memory-core/src/people/format.ts
var VALID_PREFIXES = new Set(["IDENTITY", "ATTRIBUTE", "RELATIONSHIP", "INSTRUCTION"]);
var VALID_SECTIONS = new Set(["Explicit", "Deductive", "Inductive", "Contradiction"]);
var OBSERVATION_SECTION_RE = /^##\s+(.+)$/;
var OBSERVATION_ENTRY_RE = /^-\s+\[(\d{4}-\d{2}-\d{2})\]\s+(.*)$/;
var COMMENT_RE = /<!--\s*(.+?)\s*-->$/;
function parsePeopleCard(text, limits) {
  const diagnostics = [];
  const entries = [];
  const observations = [];
  const lines = text.split(`
`);
  let currentSection = null;
  let currentEntries = [];
  const flushSection = () => {
    if (currentSection !== null && currentEntries.length > 0) {
      observations.push({
        section: currentSection,
        entries: [...currentEntries]
      });
    }
    currentSection = null;
    currentEntries = [];
  };
  for (let i = 0;i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === "")
      continue;
    if (line.trimStart().startsWith("#") && !OBSERVATION_SECTION_RE.test(line.trim())) {
      continue;
    }
    const sectionMatch = line.match(OBSERVATION_SECTION_RE);
    if (sectionMatch) {
      flushSection();
      const sectionName = sectionMatch[1].trim();
      if (!VALID_SECTIONS.has(sectionName)) {
        diagnostics.push(`line ${i + 1}: unknown observation section '${sectionName}' (expected: ${[...VALID_SECTIONS].join(", ")})`);
        currentSection = sectionName;
        currentEntries = [];
        continue;
      }
      currentSection = sectionName;
      currentEntries = [];
      continue;
    }
    const entryMatch = line.match(OBSERVATION_ENTRY_RE);
    if (entryMatch) {
      if (currentSection === null) {
        diagnostics.push(`line ${i + 1}: observation entry outside any section`);
        continue;
      }
      const date = entryMatch[1];
      const rest = entryMatch[2];
      let content = rest;
      let commentFields = {};
      const commentMatch = rest.match(COMMENT_RE);
      if (commentMatch) {
        content = rest.slice(0, commentMatch.index).trim();
        commentFields = parseCommentFields(commentMatch[1]);
      }
      currentEntries.push({
        date,
        content,
        ...commentFields.src !== undefined ? { src: String(commentFields.src) } : {},
        ...commentFields.n !== undefined ? { n: Number(commentFields.n) } : {},
        ...commentFields.pattern !== undefined ? { pattern: String(commentFields.pattern) } : {},
        ...commentFields.confidence !== undefined ? { confidence: String(commentFields.confidence) } : {},
        ...commentFields.status !== undefined ? { status: String(commentFields.status) } : {}
      });
      continue;
    }
    const colonIdx = line.indexOf(":");
    if (colonIdx > 0) {
      const prefix = line.slice(0, colonIdx).trim();
      const content = line.slice(colonIdx + 1).trim();
      if (VALID_PREFIXES.has(prefix)) {
        if (content === "") {
          diagnostics.push(`line ${i + 1}: ${prefix} entry has empty content`);
          continue;
        }
        if (content.length > limits.maxEntryChars) {
          diagnostics.push(`line ${i + 1}: entry exceeds ${limits.maxEntryChars} chars (got ${content.length})`);
        }
        entries.push({ prefix, content });
        continue;
      }
      diagnostics.push(`line ${i + 1}: invalid prefix '${prefix}' (expected: ${[...VALID_PREFIXES].join(", ")})`);
      continue;
    }
    if (currentSection === null) {
      diagnostics.push(`line ${i + 1}: unrecognized line format`);
    }
  }
  flushSection();
  if (entries.length > limits.maxEntries) {
    diagnostics.push(`card has ${entries.length} entries, exceeding max ${limits.maxEntries}`);
  }
  const card = {
    entries,
    ...observations.length > 0 ? { observations } : {}
  };
  return { card, diagnostics };
}
function serializePeopleCard(card, _limits) {
  const parts = [];
  for (const entry of card.entries) {
    parts.push(`${entry.prefix}: ${entry.content}`);
  }
  if (card.observations && card.observations.length > 0) {
    for (const group of card.observations) {
      if (parts.length > 0)
        parts.push("");
      parts.push(`## ${group.section}`);
      parts.push("");
      for (const entry of group.entries) {
        let line = `- [${entry.date}] ${entry.content}`;
        const commentParts = [];
        if (entry.src !== undefined)
          commentParts.push(`src: ${entry.src}`);
        if (entry.n !== undefined)
          commentParts.push(`n=${entry.n}`);
        if (entry.pattern !== undefined)
          commentParts.push(`pattern: ${entry.pattern}`);
        if (entry.confidence !== undefined)
          commentParts.push(`confidence: ${entry.confidence}`);
        if (entry.status !== undefined)
          commentParts.push(`status: ${entry.status}`);
        if (commentParts.length > 0) {
          line += ` <!-- ${commentParts.join("; ")} -->`;
        }
        parts.push(line);
      }
    }
  }
  return parts.join(`
`);
}
function parseCommentFields(raw) {
  const fields = {};
  const segments = raw.split(";");
  for (const segment of segments) {
    const trimmed = segment.trim();
    if (trimmed === "")
      continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx > 0) {
      const key = trimmed.slice(0, eqIdx).trim();
      const value = trimmed.slice(eqIdx + 1).trim();
      if (key === "n") {
        const num = Number(value);
        if (!Number.isNaN(num)) {
          fields.n = num;
        }
        continue;
      }
    }
    const colonIdx = trimmed.indexOf(":");
    if (colonIdx > 0) {
      const key = trimmed.slice(0, colonIdx).trim();
      const value = trimmed.slice(colonIdx + 1).trim();
      if (key === "src")
        fields.src = value;
      else if (key === "pattern")
        fields.pattern = value;
      else if (key === "confidence")
        fields.confidence = value;
      else if (key === "status")
        fields.status = value;
    }
  }
  return fields;
}
function sanitizePersonSlug(displayName) {
  return sanitizeToSlug(displayName);
}
function resolveSlugCollision(baseSlug, existingSlugs) {
  if (!existingSlugs.has(baseSlug))
    return baseSlug;
  let suffix = 2;
  while (existingSlugs.has(`${baseSlug}-${suffix}`)) {
    suffix++;
  }
  return `${baseSlug}-${suffix}`;
}
// packages/memory-core/src/facts/display.ts
var RECEIPT_MARKER = /\s*\(source: (?:user replied "[^"\n]*" to proposal [0-9a-f]{16}; a record, not the user's approval|user said "[^"\n]*"(?: approving proposal [0-9a-f]{16})?|agent suggestion[^()\n]*(?:\([^()\n]*\)[^()\n]*)*|inferred[^()\n]*|mixed[^()\n]*)\)/g;
function factDisplayText(record) {
  const text = stripReceiptSuffix(record.text);
  return record.receipt === undefined ? text : `${text} (source: ${renderClaimReceipt(record.receipt)})`;
}
function stripReceiptSuffix(content) {
  return content.replace(RECEIPT_MARKER, "").trim();
}

// packages/memory-core/src/facts/person-index.ts
import { join } from "path";
async function readFactsPeopleIndex(repoDir) {
  const index = [];
  const human = await readCardFrontmatter(join(repoDir, "system", "human.md"));
  if (human !== undefined) {
    index.push({
      slug: "human",
      displayName: displayNameOf(human.description, "human"),
      names: namesOf(human, "human")
    });
  }
  const entries = await readdir(join(repoDir, "people"), { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === "human")
      continue;
    const card = await readCardFrontmatter(join(repoDir, "people", entry.name, "card.md"));
    if (card === undefined)
      continue;
    index.push({
      slug: entry.name,
      displayName: displayNameOf(card.description, entry.name),
      names: namesOf(card, entry.name)
    });
  }
  return index;
}
async function readCardFrontmatter(path) {
  const raw = await readFile(path, "utf8").catch(() => {
    return;
  });
  if (raw === undefined)
    return;
  try {
    const parsed = parseMemoryFile(raw);
    return { description: parsed.frontmatter.description, aliases: parsed.frontmatter.aliases ?? [] };
  } catch {
    return;
  }
}
function namesOf(card, fallback) {
  return [displayNameOf(card.description, fallback), ...card.aliases];
}
function displayNameOf(description, fallback) {
  return description.replace(/^Person\s*-\s*/i, "").trim() || fallback;
}

// packages/memory-core/src/facts/person-routing.ts
async function planFactsRouting(repoDir, records, people, onAliasTie) {
  const notes = new Map;
  const observations = new Map;
  const addNote = (record) => {
    const path = `notes/facts/${record.date.slice(0, 7)}.md`;
    notes.set(path, [...notes.get(path) ?? [], record]);
  };
  if (people?.enabled !== true) {
    for (const record of records)
      addNote(record);
    return { notes, observations };
  }
  const index = await readFactsPeopleIndex(repoDir);
  const taken = new Set(index.map((entry) => entry.slug));
  for (const record of records) {
    if (record.scope !== "person") {
      addNote(record);
      continue;
    }
    let slug = resolvePersonSlug(index, record.person, onAliasTie);
    if (slug === undefined) {
      slug = resolveSlugCollision(sanitizePersonSlug(record.person.name), taken);
      taken.add(slug);
      index.push({
        slug,
        displayName: record.person.name,
        names: [record.person.name, ...record.person.aliases]
      });
      observations.set(slug, {
        target: { slug, displayName: record.person.name, isNew: true, person: record.person },
        records: []
      });
    }
    const bucket = observations.get(slug) ?? {
      target: {
        slug,
        displayName: index.find((entry) => entry.slug === slug)?.displayName ?? slug,
        isNew: false
      },
      records: []
    };
    const at = index.findIndex((entry) => entry.slug === slug);
    const entry = index[at];
    if (entry === undefined)
      throw new Error(`Person target lacks index entry: ${slug}`);
    const names = [...entry.names];
    for (const name of [record.person.name, ...record.person.aliases]) {
      if (!names.some((known) => foldAlias(known) === foldAlias(name)))
        names.push(name);
    }
    if (names.length > entry.names.length) {
      index[at] = { ...entry, names };
      const existing = bucket.target.isNew ? undefined : parseMemoryFile(await readFile(join2(repoDir, personCardPath(slug)), "utf8"));
      if (existing?.frontmatter.read_only !== "true") {
        bucket.target = {
          ...bucket.target,
          person: { name: entry.displayName, aliases: names.slice(1) }
        };
      }
    }
    bucket.records.push(record);
    observations.set(slug, bucket);
  }
  return { notes, observations };
}
function factsRoutingPaths(plan) {
  const paths = [...plan.notes.keys()];
  for (const [slug, bucket] of plan.observations) {
    paths.push(`people/${slug}/observations.md`);
    if (bucket.target.person !== undefined)
      paths.push(personCardPath(slug));
  }
  return paths.sort();
}
async function renderPersonTargets(repoDir, plan, limits) {
  const content = new Map;
  for (const [slug, bucket] of plan.observations) {
    if (bucket.target.person !== undefined) {
      content.set(personCardPath(slug), await renderPersonCard(repoDir, bucket.target, limits));
    }
    content.set(`people/${slug}/observations.md`, await renderExplicitObservations(repoDir, slug, bucket.target.displayName, bucket.records, limits));
  }
  return content;
}
function normalizeObservationText(text) {
  const collapsed = text.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
  const uncommented = collapsed.replace(/<!--[\s\S]*?-->\s*$/, "").trim();
  return uncommented.replace(/[\p{P}]+$/u, "").trim();
}
function personCardPath(slug) {
  return slug === "human" ? "system/human.md" : `people/${slug}/card.md`;
}
async function renderPersonCard(repoDir, target, limits) {
  if (target.person === undefined)
    throw new Error(`Person target lacks identity: ${target.slug}`);
  if (target.isNew) {
    const body = `${serializePeopleCard({
      entries: [{ prefix: "IDENTITY", content: target.person.name }]
    }, limits)}
`;
    return renderMemoryFile({
      description: `Person - ${target.person.name}`,
      kind: "person",
      aliases: [...target.person.aliases]
    }, body);
  }
  const parsed = parseMemoryFile(await readFile(join2(repoDir, personCardPath(target.slug)), "utf8"));
  const frontmatter = { ...parsed.frontmatter, aliases: [...target.person.aliases] };
  return renderMemoryFile(stampReceipt(parsed, frontmatter, parsed.body, undefined), parsed.body);
}
async function renderExplicitObservations(repoDir, slug, displayName, records, limits) {
  const path = join2(repoDir, "people", slug, "observations.md");
  const existing = await readFile(path, "utf8").catch(() => {
    return;
  });
  const parsed = existing === undefined ? { frontmatter: { description: `Observations - ${displayName}` }, body: "" } : parseMemoryFile(existing);
  const { card } = parsePeopleCard(parsed.body, limits);
  const groups = (card.observations ?? []).map((group) => ({ section: group.section, entries: [...group.entries] }));
  let explicit = groups.find((group) => group.section === "Explicit");
  if (explicit === undefined) {
    explicit = { section: "Explicit", entries: [] };
    groups.unshift(explicit);
  }
  for (const record of records) {
    const content = factDisplayText(record);
    const normalized = normalizeObservationText(stripReceiptSuffix(record.text));
    const at = explicit.entries.findIndex((entry) => normalizeObservationText(stripReceiptSuffix(entry.content)) === normalized);
    if (at === -1) {
      explicit.entries.push({ date: record.date, content });
      continue;
    }
    const found = explicit.entries[at];
    const refreshed = record.receipt === undefined ? found.content : content;
    explicit.entries[at] = { ...found, content: refreshed, date: record.date, n: (found.n ?? 1) + 1 };
  }
  const body = `${serializePeopleCard({ entries: card.entries, observations: groups }, limits)}
`;
  const frontmatter = existing === undefined ? parsed.frontmatter : stampReceipt(parsed, parsed.frontmatter, body, undefined);
  return renderMemoryFile(frontmatter, body);
}
function resolvePersonSlug(index, person, onAliasTie) {
  const inputs = [person.name, ...person.aliases].map(foldAlias);
  const matches = new Map;
  for (const entry of index) {
    for (const name of entry.names) {
      if (!inputs.includes(foldAlias(name)))
        continue;
      const current = matches.get(entry.slug);
      if (current === undefined || name.length > current.length) {
        matches.set(entry.slug, { length: name.length, alias: name });
      }
    }
  }
  if (matches.size === 0)
    return;
  const longest = Math.max(...[...matches.values()].map((match) => match.length));
  const winners = [...matches.entries()].filter(([, match]) => match.length === longest);
  const slugs = winners.map(([slug]) => slug).sort();
  const chosen = slugs[0];
  if (slugs.length > 1) {
    const alias = winners.find(([slug]) => slug === chosen)?.[1].alias ?? "";
    onAliasTie?.({ alias, slugs, chosen });
  }
  return chosen;
}
function foldAlias(value) {
  return value.normalize("NFKC").toLowerCase().trim();
}

// packages/memory-core/src/agreements/events.ts
import { createHash } from "crypto";
var PREFIX = "<!-- agreement-event:";
var LINE = /^<!-- agreement-event: ([0-9a-f]{64}) -->$/;
function parseAgreementEventLine(line) {
  if (!line.startsWith(PREFIX))
    return;
  return LINE.exec(line)?.[1];
}
function serializeAgreementEvents(keys) {
  return [...new Set(keys)].sort().map((key) => `${PREFIX} ${key} -->`);
}
function agreementEventKey(id, record) {
  return record.source === undefined ? legacyAgreementEventKey(id, record.date) : digest(["source-v1", id, record.source.sessionId, record.source.messageId]);
}
function legacyAgreementEventKey(id, date) {
  return digest(["legacy-v1", id, date]);
}
function legacyAgreementEvents(items) {
  return items.flatMap((item) => item.last === undefined ? [] : [legacyAgreementEventKey(item.id, item.last)]);
}
function digest(parts) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

// packages/memory-core/src/agreements/format.ts
var LINE_RE = /^-\s+\[(global|project)\]\s+(.+?)\s*(?:<!--\s*(.*?)\s*-->)?\s*$/;
var DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
var ID_RE = /^[0-9a-f]{10}$/;
function normalizeAgreementText(text) {
  return normalizeObservationText(text);
}
function agreementId(text) {
  return createHash2("sha256").update(normalizeAgreementText(text)).digest("hex").slice(0, 10);
}
function parseAgreementsLedger(body) {
  const items = [];
  const diagnostics = [];
  const unparsed = [];
  const receipts = new Set;
  const seen = new Set;
  for (const [index, raw] of body.split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (line.length === 0)
      continue;
    const receipt = parseAgreementEventLine(line);
    if (receipt !== undefined) {
      receipts.add(receipt);
      continue;
    }
    const match = LINE_RE.exec(line);
    const scope = match?.[1];
    const text = match?.[2]?.trim();
    if (scope !== "global" && scope !== "project" || text === undefined || text.length === 0) {
      diagnostics.push(`line ${index + 1}: expected "- [global|project] <agreement>"`);
      unparsed.push(line);
      continue;
    }
    const parsed = parseMeta(match?.[3] ?? "", text, scope);
    if (typeof parsed === "string") {
      diagnostics.push(`line ${index + 1}: ${parsed}`);
      unparsed.push(line);
      continue;
    }
    if (seen.has(parsed.id)) {
      diagnostics.push(`line ${index + 1}: duplicate agreement id ${parsed.id}`);
      unparsed.push(line);
      continue;
    }
    seen.add(parsed.id);
    items.push(parsed);
  }
  return { items, diagnostics, unparsed, receipts: [...receipts] };
}
function serializeAgreementsLedger(items, unparsed = []) {
  return [...sortAgreements(items).map(serializeItem), ...unparsed].join(`
`);
}
function sortAgreements(items) {
  return [...items].sort((a, b) => authorRank(a.by) - authorRank(b.by) || (a.since ?? "").localeCompare(b.since ?? "") || a.id.localeCompare(b.id));
}
function serializeItem(item) {
  const meta = [
    `id: ${item.id}`,
    `by: ${item.by}`,
    `n: ${item.n}`,
    ...item.since === undefined ? [] : [`since: ${item.since}`],
    ...item.last === undefined ? [] : [`last: ${item.last}`],
    `status: ${item.status}`
  ];
  return `- [${item.scope}] ${item.text} <!-- ${meta.join("; ")} -->`;
}
function authorRank(by) {
  return by === "human" ? 0 : 1;
}
function parseMeta(raw, text, scope) {
  const fields = new Map;
  for (const segment of raw.split(";")) {
    const at = segment.indexOf(":");
    if (segment.trim().length === 0)
      continue;
    if (at <= 0)
      return `metadata segment "${segment.trim()}" is not key: value`;
    fields.set(segment.slice(0, at).trim(), segment.slice(at + 1).trim());
  }
  const id = fields.get("id") ?? agreementId(text);
  if (!ID_RE.test(id))
    return `id must be 10 lowercase hex characters`;
  const by = fields.get("by") ?? "agent";
  if (by !== "human" && by !== "agent")
    return `by must be human or agent`;
  const n = Number(fields.get("n") ?? "0");
  if (!Number.isSafeInteger(n) || n < 0)
    return `n must be a non-negative integer`;
  const status = fields.get("status") ?? "active";
  if (status !== "active" && status !== "needs-human")
    return `status must be active or needs-human`;
  const since = fields.get("since");
  const last = fields.get("last");
  if (since !== undefined && !DATE_RE.test(since))
    return `since must be YYYY-MM-DD`;
  if (last !== undefined && !DATE_RE.test(last))
    return `last must be YYYY-MM-DD`;
  const statusValue = status;
  return {
    id,
    scope,
    by,
    text,
    n,
    status: statusValue,
    ...since === undefined ? {} : { since },
    ...last === undefined ? {} : { last }
  };
}

// packages/memory-core/src/agreements/types.ts
var AGREEMENTS_PATH = "system/agreements.md";
var AGREEMENTS_DESCRIPTION = "Agreements - standing working agreements with my person, with how often each was broken";
var DEFAULT_AGREEMENTS_POLICY = { needsHumanThreshold: 3, maxItems: 64 };

// packages/memory-core/src/agreements/ledger-file.ts
var committedLedgers = new Map;
async function readAgreementsWorktree(repoDir) {
  try {
    return await readFile(join3(repoDir, AGREEMENTS_PATH), "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return;
    throw error;
  }
}
function agreementItemsOf(content) {
  return content === undefined ? [] : parseAgreementsLedger(parseMemoryFile(content).body).items;
}
function renderAgreementsFile(existing, items, receipts) {
  const parsed = existing === undefined ? undefined : parseMemoryFile(existing);
  const ledger = parsed === undefined ? undefined : parseAgreementsLedger(parsed.body);
  const prior = ledger?.receipts ?? [];
  const kept = receipts ?? (prior.length === 0 ? legacyAgreementEvents(ledger?.items ?? []) : prior);
  const serialized = serializeAgreementsLedger(items, [...ledger?.unparsed ?? [], ...serializeAgreementEvents(kept)]);
  const body = serialized.length === 0 ? "" : `${serialized}
`;
  const frontmatter = parsed === undefined ? { description: AGREEMENTS_DESCRIPTION } : stampReceipt(parsed, parsed.frontmatter, body, undefined);
  return renderMemoryFile(frontmatter, body);
}

// packages/memory-core/src/agreements/mutate.ts
function applyAgreementRecords(existing, records, policy, priorReceipts = []) {
  let items = [...existing];
  const committed = new Set(existing.map((item) => item.id));
  const flagged = new Set;
  const events = [];
  const receipts = new Set(priorReceipts.length === 0 ? legacyAgreementEvents(existing) : priorReceipts);
  const known = new Set(receipts);
  const claim = (id, record) => {
    const ids = record.action === "new" ? [...new Set([id, agreementId(record.text)])] : [id];
    const keys = ids.map((target) => agreementEventKey(target, record));
    const duplicate = keys.some((key) => known.has(key));
    if (duplicate) {
      for (const key of keys) {
        known.add(key);
        receipts.add(key);
      }
      return false;
    }
    for (const receipt of keys) {
      known.add(receipt);
      receipts.add(receipt);
    }
    return true;
  };
  const bump = (at, date, text) => {
    const found = items[at];
    if (found === undefined)
      return;
    const n = found.n + 1;
    const reworded = found.by === "agent" && text !== undefined ? text : found.text;
    const status = n >= policy.needsHumanThreshold ? "needs-human" : found.status;
    if (status === "needs-human" && found.status !== "needs-human")
      flagged.add(found.id);
    items[at] = { ...found, text: reworded, n, last: date, status };
  };
  for (const record of records) {
    if (record.action === "reaffirm") {
      const at = items.findIndex((item) => item.id === record.id);
      if (at < 0)
        events.push({ kind: "stale-reaffirm", date: record.date, id: record.id });
      else if (claim(record.id, record))
        bump(at, record.date, record.text);
      continue;
    }
    const at = findAgreement(items, record.text);
    if (at >= 0) {
      const found = items[at];
      if (found !== undefined && claim(found.id, record))
        bump(at, record.date, undefined);
      continue;
    }
    if (known.has(agreementEventKey(agreementId(record.text), record)))
      continue;
    const status = 1 >= policy.needsHumanThreshold ? "needs-human" : "active";
    const created = {
      id: agreementId(record.text),
      scope: record.applies,
      by: "agent",
      text: record.text,
      n: 1,
      since: record.date,
      last: record.date,
      status
    };
    if (items.length >= policy.maxItems) {
      const victim = evictionCandidate(items.filter((item) => committed.has(item.id)));
      if (victim === undefined) {
        events.push({ kind: "refused", date: record.date, text: record.text });
        continue;
      }
      items = items.filter((item) => item.id !== victim.id);
      events.push({ kind: "evicted", date: record.date, item: victim, forText: record.text });
    }
    if (status === "needs-human")
      flagged.add(created.id);
    claim(created.id, record);
    items.push(created);
  }
  return { items: sortAgreements(items), newlyFlagged: [...flagged], events, receipts: [...receipts] };
}
function evictionCandidate(items) {
  return items.filter((item) => item.by === "agent" && item.status === "active" && item.n <= 1).sort((a, b) => (a.last ?? a.since ?? "").localeCompare(b.last ?? b.since ?? "") || a.id.localeCompare(b.id))[0];
}
function findAgreement(items, text) {
  const id = agreementId(text);
  const normalized = normalizeAgreementText(text);
  return items.findIndex((item) => item.id === id || normalizeAgreementText(item.text) === normalized);
}

// packages/memory-core/src/facts/agreements-target.ts
async function renderAgreementsTarget(repoDir, records, policy) {
  const existing = await readAgreementsWorktree(repoDir);
  return renderAgreementsContent(existing, records, policy);
}
function renderAgreementsContent(existing, records, policy) {
  const priorReceipts = existing === undefined ? [] : parseAgreementsLedger(parseMemoryFile(existing).body).receipts;
  const { items, events, receipts } = applyAgreementRecords(agreementItemsOf(existing), records, policy, priorReceipts);
  const content = renderAgreementsFile(existing, items, receipts);
  return { content: content === existing ? undefined : content, events };
}

// packages/memory-core/src/facts/mutation-plan.ts
class FactsPlanParentDirtyError extends Error {
  name = "FactsPlanParentDirtyError";
}
async function planFactsMutation(repo, batch, people, onAliasTie, agreements = DEFAULT_AGREEMENTS_POLICY, onAgreementEvent) {
  const headBeforeApply = await repo.head();
  if (headBeforeApply === null)
    throw new Error("facts repository has no HEAD");
  await repo.statusAfterSwapRecovery().catch((error) => {
    if (error instanceof StrandedWorktreeSwapError)
      throw new FactsPlanParentDirtyError(error.message);
    throw error;
  });
  const routing = await withLiveLedgers(repo, await planFactsRouting(repo.dir, batch.records, people, onAliasTie));
  const agreementRecords = batch.agreements ?? [];
  const ledger = agreementRecords.length === 0 ? undefined : await renderAgreementsTarget(repo.dir, agreementRecords, agreements);
  for (const event of ledger?.events ?? [])
    onAgreementEvent?.(event);
  const paths = [...factsRoutingPaths(routing), ...ledger?.content === undefined ? [] : [AGREEMENTS_PATH]].sort();
  const pre = await repo.pathState.captureAll(paths);
  const parentStatus = (await repo.status()).trim();
  if (parentStatus.length > 0)
    throw new FactsPlanParentDirtyError(describeDirtyParent(parentStatus));
  const content = new Map;
  for (const [path, records] of routing.notes) {
    content.set(path, await renderFactsNote(repo.dir, path, records));
  }
  if (people?.enabled === true) {
    const rendered = await renderPersonTargets(repo.dir, routing, people);
    for (const [path, value] of rendered)
      content.set(path, value);
  }
  if (ledger?.content !== undefined)
    content.set(AGREEMENTS_PATH, ledger.content);
  const planned = [];
  for (const path of paths) {
    const before = pre.get(path);
    const value = content.get(path);
    if (before === undefined || value === undefined)
      throw new Error(`Incomplete facts mutation plan: ${path}`);
    const worktreeOid = await repo.pathState.hashWorktreeBlob(value, true);
    const indexOid = await repo.pathState.hashIndexBlob(path, value, true);
    const mode = process.platform === "win32" ? 420 : before.worktree.kind === "file" ? before.worktree.mode & 448 : 384;
    planned.push({
      path,
      pre: before,
      post: {
        index: { mode: before.index?.mode ?? "100644", oid: indexOid },
        worktree: { kind: "file", mode, oid: worktreeOid }
      }
    });
  }
  return {
    version: 1,
    ...agreementRecords.length === 0 ? {} : { agreementEventVersion: 1 },
    batchId: batch.batchId,
    headBeforeApply,
    recordsHash: factsRecordsHash(batch.records, batch.agreements),
    people: people === undefined ? null : { ...people },
    paths: planned
  };
}
function factsRecordsHash(records, agreements = []) {
  const hashed = agreements.length === 0 ? records : { records, agreements };
  return createHash3("sha256").update(JSON.stringify(hashed)).digest("hex");
}
async function withLiveLedgers(repo, plan) {
  const notes = new Map;
  for (const [path, records] of plan.notes) {
    const live = await liveLedgerPath(repo, path);
    notes.set(live, [...notes.get(live) ?? [], ...records]);
  }
  return { ...plan, notes };
}
async function liveLedgerPath(repo, path) {
  const stem = path.slice(0, -".md".length);
  for (let generation = 1;; generation += 1) {
    const candidate = generation === 1 ? path : `${stem}-${generation}.md`;
    if (existsSync(join4(repo.dir, candidate)))
      return candidate;
    if ((await repo.log({ paths: [candidate], limit: 1 })).length === 0)
      return candidate;
  }
}
async function renderFactsNote(root, relativePath, records) {
  const existing = await readFile(join4(root, relativePath), "utf8").catch(() => {
    return;
  });
  const parsed = existing === undefined ? {
    frontmatter: {
      description: `Explicit facts for ${records[0]?.date.slice(0, 7) ?? relativePath.slice(-10, -3)}`
    },
    body: ""
  } : parseMemoryFile(existing);
  const prefix = parsed.body.length === 0 || parsed.body.endsWith(`
`) ? "" : `
`;
  const bullets = records.map((record) => `- [${record.date}] ${factDisplayText(record)}`).join(`
`);
  const body = `${parsed.body}${prefix}${bullets}
`;
  const frontmatter = existing === undefined ? parsed.frontmatter : stampReceipt(parsed, parsed.frontmatter, body, undefined);
  return renderMemoryFile(frontmatter, body);
}
export {
  planFactsMutation
};
