# memory commands

The memory slash commands. `register.ts` is the only place command names are declared (`MEMORY_COMMAND_NAMES`), and the memory component calls `registerMemoryCommands(pi, deps)` once.

## Where to look

| Path | Purpose |
|------|---------|
| `register.ts` / `metadata.ts` | Registrar, and the name, description and argument hint of each lazy command. |
| `runtime.ts` / `runtime-loader.ts` | Sidecar entry (`#omo-memory-commands-runtime`, `extensions/omo-memory-commands.js`) and its shared loader. |
| `types.ts` / `args.ts` / `repo.ts` / `backup.ts` | Dependency and identity seams, argument parsing, repository access, backups. |
| `memory.ts` / `memory-unlock.ts` | `/memory` view, `adopt`, `doctor` and `unlock`. |
| `memfs*.ts` | `/memfs`; its runtime loads on first use. |
| `doctor*.ts` | `/doctor`; its runtime loads on first use. |
| `people*.ts` | `/people`. `people.ts` is only the registration shell; the runtime ships in the palace sidecar (`../palace/runtime.ts`). |
| `agreements.ts` / `agreements-explain.ts` | `/agreements [list [--all]] \| explain <id> [<session-id> <message-id>] \| add [--project] <text> \| ack <id> \| retire <id> \| restore <id> \| drop <id>`. `explain` reads committed HEAD only and reports metadata plus optional receipt membership. New rules start at zero. Only reported breaches increase the count. Older counts may include first observations and repeats. |
| `facts*.ts` | `/facts` status and retry. |
| `memory-repository.ts` | Push-only git mirror. Device sync is a separate feature (`../sync-*.ts`). |

## Rules

- Nothing in the entry bundle may import `runtime.ts` or a lazy command module statically. `runtime.ts` also carries dream selection, runtime retention and the stale-lock reaper for other memory modules.
- A failed sidecar load is not cached. It answers an actionable error, and the next invocation retries.
- `people.enabled` is checked inside the handler. Reading settings at registration would disturb the enablement latch.
- Command output never enters model context. Handlers return a string, and user notifications go only through the injected `respond` seam.
- `/init` never overwrites an existing memory repository.
- `/memfs reset` is the destructive path. It needs confirmation, or `--force` when noninteractive, and always writes a backup first.
- `/memory unlock <lock>` refuses while a live holder, repository user or memory writer is visible, or when the writer cannot be determined, with or without `--force`; `--force` skips only the prompt. It inspects the lock again right before the unlink and keeps one that changed.
- `/agreements` is the only writer of `by: human` items. It commits with `Omo-Writer: human-command` and refreshes the prompt cache. `/agreements explain` is read-only and reads committed HEAD.
- `/facts retry [--conversation <id>]` is the only unpark path. It returns parked files to the hot queue, clears their failure records and starts one attempt; it never moves either watermark.
- A corrupt `failures.json` renders as unreadable, never as zeros.

To add a command, declare it in `register.ts` and `MEMORY_COMMAND_NAMES`. Unless it owns a runtime of its own, add it to `metadata.ts` and the registrar table in `runtime.ts` too. Colocate its test.

```bash
bun test packages/omo-senpi/src/components/memory/commands
bun check --no-script --all -p packages/omo-senpi/tsconfig.json
```
