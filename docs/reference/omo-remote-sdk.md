# omo-ai/remote: the remote SDK

`omo-ai/remote` is the remote module of omo, importable from a script. It is the same client `omo remote` and the
TUI's `/remote` use, so a script sees the same devices, sessions and errors they do. Install `omo-ai` (it is the package
that carries the `omo` command) and import it by name:

```ts
import { openRemote } from "omo-ai/remote"

const remote = openRemote()
try {
  const devices = await remote.devices.list()
  if (devices.kind === "error") throw new Error(`${devices.code}: ${devices.next_action}`)
  for (const device of devices.value) console.log(device.name, device.online ? "online" : "offline")
} finally {
  remote.close()
}
```

## Identity

`openRemote()` acts as the person running the script, like the `omo` command does: it uses this OS user's device
service and sign-in for other devices. Agent sessions use their thread tools, which act as that session.

## Sessions on this device

`openRemote()` uses this process's agent directory and socket. To select another engine, pass
`openRemote({ engine: { agentDir, socket } })`. Omit `socket` to use the operator socket under `agentDir`.
The installed plugin ships the same module at `plugin/runtime/remote-sdk/sdk.js` for Node 24 or later.

`sessions.list({ device: "local" })` returns handles of the form `local/<durable id>`. They work offline and
signed out, without a device service, and stay valid after sign-in. A terminal session answers `unsupported`.

An engine unloads an idle session and keeps its transcript. Such a session answers `not_resumable` with
`details.reason === "parked"`. Open it again with `sessions.open({ device, session: "<durable id>" })`, then retry. The
handle, the history and the protection against a repeated `clientMessageId` stay. `session` works on another device too,
and takes no settings of a new session. There a parked session answers `not_found` to an attach, so only the `not_found`
of `sessions.open` means that the session does not exist.

`sessions.close` retires a session for good: afterwards it answers `target_retired`, to `sessions.open` too. A client that
acts for an agent's session or for a connector may not open an existing session again. Repeating `sessions.open({ session })`
under the same `idempotency_key` after an `uncertain` answer looks again; for a new session the key keeps that answer, so
that no second one is made.

A refused open on this device carries the engine's code in `details.engine_code`, and in `engine_reason` and `engine_action`
why and what to do, when the engine says so. These are the engine's own names, lower case with underscores, at most 64
characters. A newer engine can send ones this page does not list. Anything else it says stays out of the answer.

If a lookup returns `device_unavailable` with `details.reason === "listing_incomplete"`, keep the handle and retry.
The operator did not answer or another endpoint was silent. A lookup returns `not_found` only when the operator
answered, every other endpoint answered or was confirmed gone, and no transcript in the engine's sessions directory carries
the id, whatever the file is called. If one that may be the session's cannot be read, or if transcripts keep moving while
they are read, the answer is `device_unavailable` with `details.reason === "transcripts_unreadable"`. The lookup trusts
that a transcript moves by a rename and that its header is never rewritten for another session; the engine does neither
otherwise. If you link transcripts from another place, do not swap folders above theirs during a lookup. While something keeps changing such a folder, its permissions too, a miss
stays `transcripts_unreadable`: each lookup reads three times and then answers, so ask again once the folder is quiet. On another device every engine the device lists has to say that it does not know the session. Beside an engine too old
for that lookup an unknown id stays `device_unavailable`, so a retry helps only after that engine is updated.

## Results and errors

Every member settles with data and never throws:

- `{ kind: "ok", value }` on success;
- `{ kind: "error", code, message, next_action, uncertain?, details? }` on failure. `code` is one of `REMOTE_CODES`
  (exported), and `next_action` names the SDK call that fixes it. `uncertain: true` on a mutating call means the
  remote side may have applied it; read the state before retrying.

Every member takes an optional last argument `{ signal?: AbortSignal, deadlineMs?: number }`. An abort answers
`cancelled`; a member that runs past its deadline answers `timeout`.

The `command` and `read` of an attach take it too. A zero, negative or `NaN` deadline returns `timeout` before sending
anything, without `uncertain`. If the connection drops after a command was written, the failure carries `uncertain: true`.
A command refused before writing and a `read` never carry that mark. A relay command timeout includes its `command_id`.
The first `get_state` in `sessions.follow` waits at most 30 s.

A command waits 125 s by default, on this device and on another one. Nothing
is reported while it waits, but the attach's `events` go on. The engine answers a `prompt` only once it has taken it, after it
shortened a long conversation, which can take minutes: name a longer `deadlineMs` there, or `Infinity` (about 24.8 days, the runtime timer limit). On another device the
relay ends a command after 30 minutes and a read after 30 s at the latest. A read of this device's own session waits 30 s by
default, or as long as you say.

When the wait ends, by its deadline or its `signal`, the command itself is not taken back. Send the same `prompt` with the same
`clientMessageId` to learn what became of it: it does not run twice.

## Members

| member | what it does |
|---|---|
| `service.info()`, `service.status()` | this device's service version and state |
| `service.setEnabled(on)`, `service.control()`, `service.setControl(on)` | the service switch and the attach setting |
| `service.wake()`, `service.setWake(on \| null)` | the device's session-wake switch (`null` restores the default) |
| `service.bootstrap(setup)` | installs and connects the device service; a client built without the bootstrap runner answers `unsupported` |
| `devices.list()` | every device on the account, this one marked `self: true`; `online` is a property of the device |
| `devices.resolve(idOrName)` | one device, by id or by the name the list shows |
| `sessions.list(filter?)` | ONE list across every device (`all_scope: true`), each row naming its device; `unanswered` names devices that missed the round |
| `sessions.resolve(address, scope?)` | one address (durable id, alias, name or `<device>/<session>`) to its row |
| `sessions.get(thread)` | one session's detail |
| `sessions.open({ device, workspace?, worktree?, model?, reasoning?, preset?, name?, first? })` | create a session on any device, through the same create path as `thread_create` and `omo remote open` |
| `sessions.open({ device, session, workspace?, first? })` | open an existing session again by its durable id, with its history and settings. On this device `workspace` names the folder it goes on in, for one whose own folder is gone; another device answers `unsupported` to it. A session that runs already stays where it runs: the same folder is fine, another one is refused as `invalid_arguments` with `details.reason: "session_running_elsewhere"` and its `cwd`, and `first` is not sent. One folder that two mounts number differently counts as two. The folder is checked before `first` is sent, not with it: if you exchange the folder at that path in between, the message goes to the session where it runs |
| `sessions.send(thread, { text, mode? })`, `sessions.read(thread, { tail? })` | send input, read the transcript |
| `sessions.follow(thread)` | watch: an async stream of status changes and the turn's end; `stop()` ends it |
| `sessions.wait(thread)` | waits for the current turn to end and answers how it ended |
| `sessions.interrupt(thread)`, `sessions.close(thread)`, `sessions.archive(thread, archived)` | session control |
| `sessions.setModel(thread, "provider/id")`, `sessions.setReasoning(thread, level)` | the session's own model and thinking level, never a device default |
| `attach(thread)` | one session's live attach: snapshot, records, pending UI requests and their answers |
| `aliases.resolve(alias)`, `aliases.set(thread, alias)`, `aliases.clear(thread)` | account-wide thread aliases |
| `close()` | closes the client's one connection |

Threads are named `<device>/<session>`, as `sessions.list` returns them. A thread handle is typed: take it from a list
row or `sessions.open`, or build one with `handleOf(device, session)` or `canonicalizeThreadHandle(input, scope)` (both
exported), never by joining strings. Every remote call obeys the target session's own approval mode.

## Two devices from one script

`packages/omo-native/test/remote-sdk-two-device.ts <deviceA> <deviceB> [workspace]` opens a session on each device,
sends, watches to the end of the turn, reads the reply back and closes, timing every call. It is the acceptance check
of omo#13413.
