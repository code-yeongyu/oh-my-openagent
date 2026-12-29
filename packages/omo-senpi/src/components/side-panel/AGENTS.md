# side-panel component

An opt-in right-hand column in the TUI (`side_panel` in `omo.json`, off by default). `--omo-side-panel` can only force it on, because Senpi coerces a boolean extension flag to `true` and rejects `--no-` forms.

## Layout

| Path | Purpose |
|------|---------|
| `index.ts` | Registration shell in the entry bundle: the flag, `/side-panel-diff`, one forwarder per event. |
| `runtime.ts` | The implementation, shipped as `extensions/omo-side-panel.js` and imported by the first session with the panel on. |
| `host-surface.ts` | The only file that touches the host renderer. |
| `sections/` | Pure builders that emit `{ text, color }` rows. They must not touch the host; `body.ts` applies the theme once. |
| `data/`, `git/`, `usage/` | Readers for goal, task records, memory, git status and subscription usage. |
| `popups/`, `links.ts` | The shared viewer and the clickable-row scheme. |

## Session lifecycle

- Handlers on tool, message and turn events start their reads and return at once, because the host awaits them and every tool call queues behind them. Epoch checks drop a read that lands after its session ended.
- Tear down on `session_shutdown`, not on `session_before_switch`. The host can cancel a switch, and the session would continue without its panel.
- The live repaint timer runs only while a child is running.

## Host surface

- The renderer arrives through a zero-height anchor widget. The current layout root is wrapped in an `hstack` and restored on dispose only when it is still ours.
- A TUI mode switch rebuilds the renderer without calling widget factories again. A root that is no longer ours is that signal, and the anchor is registered again.
- A renderer without the layout seam gets a widget block above the editor, plus a notice shown once per install. The block steps aside when a layout root appears. A headless run draws nothing.
- Rows are clickable as OSC 8 links with the private `omo-panel:` scheme, which is the host's only click path into an extension. `host-surface.ts` takes over the host's `openUrl` callback and returns every foreign URL to it.
- The original callback is parked in an object on the renderer. The renderer proxy returns a new wrapper for every function read, so comparing or re-reading the function does not work.
- Wrap a row in a link only after the width calculation; the width helpers count link bytes as visible.
- The shared viewer owns the wheel and its height while it is open, because the host routes wheel events to the layout below an overlay and clips an overlay by slicing rows off its end.

## Data rules

- Git and memory reads sit behind refresh floors (`GIT_REFRESH_FLOOR_MS`, `MEMORY_REFRESH_FLOOR_MS`) instead of file watchers.
- The goal file is rewritten while the session runs, so a half-written record reads as no goal.
- Task records are scoped by `parent_session_id`. Without a session id the list is empty, so other sessions' tasks never appear.
- A live child whose residency is not `resident` counts as suspended even without a `suspension_reason`. A reason left on a terminal record is ignored.
- Usage comes from the engine (`getSubscriptionLimits`, `onSubscriptionLimits`); the panel makes no network request. `usage/accounts.ts` decides the account name and its record together, so a name can never sit above another account's numbers.
- Keep both provider spellings in `CLAUDE_PROVIDERS` and `CODEX_PROVIDERS`, current name first. Reading only a retired name fails silently.
- `side_panel.usage_poll_seconds` is retired: accepted and ignored.

## Memory section

- It reads durable state only and never consumes it. `PendingNudges.take()` deletes what it reads, so do not call it here.
- Resolve the identity exactly as the memory component does, once at mount and only when the section is on.
- `wakes.ndjson` is parsed line by line and fails closed. A truncated tail reports its counts as a minimum.
- Do not show whether the Kibitzer is awake. That state lives in its process and nothing persists it.
- `nextProbeAt` repeats one line of `components/memory/worker/park-alert.ts` on purpose, because importing that module brings in the reflection completion runtime.
