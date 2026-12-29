# comment-checker-core - apply-patch Parser and Checker Runner (Core)

Parses apply-patch edits into `CheckerEdit[]` and runs the external `@code-yeongyu/comment-checker` binary on them. Spawn is injected so the OpenCode hook, the Codex component and the Senpi component drive the same core.

## PUBLIC API (`src/index.ts`)

| Export | Source | Role |
|--------|--------|------|
| `extractApplyPatchEdits(details, args?)` | `apply-patch-edits.ts` | extract edits from metadata files or from the patch text (`*** Add/Update/Delete File:`, `*** Move to:`) |
| `getApplyPatchMetadataFiles(details)` | `apply-patch-edits.ts` | read files from nested `details.files` / `result.files` / `metadata.files` |
| `resolveCommentCheckerBinary(input)` | `runner.ts` | the cached binary when it exists, else the one in the installed `@code-yeongyu/comment-checker` package (`package-binary.ts`) |
| `COMMENT_CHECKER_RELEASE_VERSION`, `resolveCommentCheckerReleaseAsset`, `commentCheckerCacheDir` | `release.ts` | the pinned release and where each platform downloads and caches it |
| `sendAndCloseStdin` | `stdin-delivery.ts` | stdin delivery that survives a closed pipe (#6396) |
| `runCommentChecker(input, options)` | `runner.ts` | pipe `HookInput` JSON to stdin, read stdout/stderr, return `CheckResult` |
| `COMMENT_CHECKER_VERSION_MARKER`, `isCachedCommentCheckerCurrent(cacheDir)`, `recordCachedCommentCheckerRelease(cacheDir)` | `cached-release.ts` | version marker beside the binary in the shared cache slot; a missing or different marker means the cached checker is stale and must be re-downloaded (#8850) |

## NOTES

- **Exit-code contract:** `0` = clean, `2` = has comments. Any other exit code, a synchronous `spawn` throw, or a rejected `exited` (a spawn error such as EACCES / ENOEXEC) returns `{hasComments: false, message: "", failure: { exitCode, stderr }}` (`exitCode: null` when the checker never started; `stderr` trimmed to 500 chars, or the spawn error message). Callers that ignore `failure` see "no comments"; OmO Native uses it to warn once and go inert (#8850). A timeout still returns the plain empty result: a slow checker is not a broken one.
- **Spawn timeouts:** default 30s, 1s kill grace, SIGTERM then SIGKILL.
- **`SpawnProcess` is an injected interface**: `stdin.send(input): Promise<void>` (write + close, settles once; the adapter owns every stdin `error` event so a checker that exits without reading cannot crash the host, #6396), `ReadableStream<Uint8Array>` stdout/stderr, `exited: Promise<number>`. Never use the Node `ChildProcess` type directly. A failed `send` kills the child and returns the empty result.
- **Spawn and stdin failures are contained:** nothing escapes as an unhandled error. A rejected `send` alone never reports comments (an undelivered exit `2` is empty); a spawn failure is reported through `failure` as above. An output stream that cannot be read never hides the exit outcome.
- **`HookInput` is the binary's stdin contract:** the Claude Code hook JSON shape (`session_id`, `tool_name`, `hook_event_name`, `tool_input` and so on). Each adapter converts its own tool event into it.
