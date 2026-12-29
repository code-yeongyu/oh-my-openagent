# omo remote - sessions on your other devices

`omo remote` lists, starts, watches and commands the OmO sessions running on the other devices signed
in to your account. It talks to the OmO device service on this device, which holds the connection to your other
devices; `omo remote` never connects to another machine itself. `status`, `devices`, `sessions` and
`control` print a table, `enable` and `disable` print one sentence, and with `--json` each prints the
SDK's typed value as one JSON line instead; `attach` takes no `--json`
(`packages/omo-native/remote-cli.ts`). `bootstrap` prints the status rows when it connects, or a
notice on stderr when it stops; with `--json` it prints one JSON line, `{state, status}` when it
connects or `{state, notice}` when it stops (`packages/omo-native/remote-bootstrap.ts`). The session
commands `open`, `send`, `model`, `interrupt` and `close` print a short result, or with `--json` the
remote operation's typed result as one JSON line (`packages/omo-native/remote-session-verbs.ts`).

```bash
omo remote status [--json]       # the device service's connection state
omo remote devices [--json]      # the devices on this account, this device first
omo remote endpoints [forget <agent-dir> [--force]] [--json]
                                 # list this service's registered agent dirs, or withdraw one registration
omo remote sessions [--device D] [--project P] [--state running|idle|ended] [--json]
omo remote enable | disable [--json]   # set this device up and turn remote sessions on, or turn them off
omo remote control [on|off]      # whether your other devices may view and command this device's sessions
omo remote wake [on|off|default] # whether a message from your other devices may start a session here that is not running
omo remote topic send <device> <topic> <json|-> [--json]   # send a JSON message to an application topic on a device
omo remote topic watch <topic> [--after SEQ] [--count N] [--json]   # print this device's messages on a topic as they arrive
omo remote bootstrap [--json]    # set up the device service for your sign-in (every omo start runs it)
omo remote attach <session>      # open a session in the terminal UI, to watch and type
omo remote open <device> --project P [--model provider/id] [--thinking LEVEL] [--permission-preset MODE]
                [--worktree [--branch B] [--base REF]] [--prompt TEXT [--steer|--follow-up]] [--json]
                                 # start a session on another device; prints <device>/<session>
omo remote send <session> <text|-> [--steer|--follow-up] [--no-wait] [--timeout S] [--json]
                                 # send a message and print the answer as it arrives
omo remote model <session> <provider/id> [--json]   # switch the session's model
omo remote interrupt <session> [--json]   # stop the session's running turn
omo remote close <session> [--force|--graceful [--wait-ms MS]] [--json]  # end the session on its device; --force drops unread, --graceful drains
```

With `remote topic watch`, each subscriber reads independently from its own `--after` sequence
(`afterSeq` in the SDK). omo keeps no subscriber state and neither counts nor limits subscribers.
Save the last sequence yourself to resume; stopping one watch does not stop another.

`open` requires `--project` to name the working folder on the target device. Without it the command reports
`invalid_arguments` and does not create a session in the service's working directory.

`send <session> -` reads the message from stdin, so its text never appears in the process list; an empty stdin is a usage error. `close` exits 0 only when it closed the session; a session its device no longer holds is a `not_found` error with a non-zero exit.

`devices` lists this device first. With `--json`, every row has `id`, `name`, `platform`, `online`,
`last_seen_ms` and `caps` (`attach`, `machine`, `control`), and `kind` when one is reported (this device's row has
none when the account roster does not list it). Only this device's row has `self: true`; the other rows have no
`self` key. When the device service reports this device, its row reads online only while that service is
connected; with no device service, or one that does not report this device, the row is a local one (`id: "local"`,
`kind: "local"`) that reads online. While the device service answers, `sessions --device D` for a device that is
neither this device nor on the account fails with exit 2 and names it.

`model` answers one of three outcomes, read from the session's state after the switch. Applied: the model is in
effect (`model_switch: "applied"`, exit 0). Held until the session's next compaction, because its context fits the
new model only after one: it keeps running on the old model, which the answer names (`model_switch:
"after_compaction"`, `in_effect`, `pending`, exit 0); nothing more needs doing, and a thinking level asked with it
(`provider/id:high`) was not sent. The switch has landed when `omo thread list --json` shows the session's `model` as
the asked one; then set the level with the agent tool `thread_set_reasoning` (no `omo remote` verb sets a level yet).
Not applied:
the session answered and the switch is not in effect (`not_applied`, exit 1; repeating is safe). A state that cannot be read
back is `idempotency_uncertain` (exit 1): read the session's model before repeating.

`open` runs the new session in `MODE` (default: this device's own setting, else full-access), on the
model and thinking level given (default: that device's own); a model that device cannot run opens
nothing and fails with `model_not_found`. `--worktree` starts the session in a new git worktree of the
repository at `--project` on that device, on branch `B` (default `omo/thread-<time>`) at `REF` (default
its HEAD). `--prompt` hands the new session its first message, delivered as `send --no-wait` delivers
it; with `--json` the result's `prompt` field names that delivery or its failure (the session stays
open). The agent tool `thread_create` takes the same options as `model`, `reasoning`,
`permission_preset`, `worktree`, `prompt` and `delivery`; there `permission_preset` may only keep or
narrow the calling session's own mode.

## Addresses

Every session verb - `send`, `model`, `interrupt`, `close`, `attach` - takes one address, resolved by the one
resolver the thread tools use (#14305), so the same text works everywhere:

```text
address   := bare | device "/" thread
bare      := thread-id | session-id | alias | name | id-prefix
thread    := bare                      (resolved among that device's sessions only)
device    := device-id | "here" | device-name | device-id-prefix
```

- A thread id is the `thread` value `open --json` prints; it is the canonical identity of the session. A session id
  is the listing key of the `SESSION` column. A name compares as thread names do (case and spacing folded). An id
  prefix is 8+ hex characters naming one thread; a device-id prefix is 6+ characters.
- A bare address searches the account's listing; `<device>/<thread>` searches that device's sessions only. A thread id
  or a listing key that device does not list yet (a session opened a moment ago) is asked of the device itself, when
  this device's service is 0.1.31 or later; an older service answers `device_unavailable` (`wake_unavailable`) and
  sends nothing, so wait for the session to appear in `omo remote sessions`, or update OmO. A name, an alias or an id
  prefix is always taken from the listing.
- `here` names this device. `omo remote` commands the OTHER devices' sessions: a thread this device holds, by any form,
  answers `not_found` and nothing is sent; reach it with `omo thread send <thread>`.
- Failures are typed. `model`, `interrupt`, `close` and `attach` need the device online and refuse `device_offline`
  without queueing. A device that missed this listing round answers `device_unavailable`, never an empty miss. An
  ambiguous device, name or prefix, or a thread id two devices list, is `ambiguous_target`: nothing runs, and the
  candidates are printed one per line (in `--json`, under `details.candidates`). `/session` and `device/` are usage
  errors.

`send`
with `--steer` goes into the running turn, and `--no-wait` returns once the session took the message
instead of printing the answer.

Exit codes: `0` done, `1` the operation failed, `2` usage error, `3` unavailable (signed out, the
device service is not set up or not running, or it lacks the feature). `omo remote bootstrap` exits `3`
for every stop, including a failed verification or install.

## Set up a device

Remote sessions are **on by default**. When `omo login` completes, it turns them on for this device ([how to sign in from a terminal](./cli.md#omo-login-omo-logout-omo-whoami-omo-native)). What it prints
depends on whether this device already runs the current device service.

If it does, login switches remote sessions on right away and prints:

```text
Remote is on for this device: other signed-in devices can reach it. Turn off: omo remote disable
```

If it does not (a new device, or one still running an older service), login does not wait for the install. It starts
`omo remote enable --after-login` in the background, exits, and prints:

```text
Remote is turning on for this device in the background. Check: omo remote status. Turn off: omo remote disable
```

The background enable installs the service and then switches remote sessions on. Check how far it got with
`omo remote status`. To turn remote off, run `omo remote disable`, even while the background enable is still running:
the enable sees the record and leaves remote off.

Every omo start then keeps the device set up (`omo remote bootstrap`). `omo remote disable` turns remote sessions
off and records that in `~/.omo/remote-sessions.json`, so neither `omo login` nor an omo start turns them on again;
`omo login` then says so (`Remote is off for this device, as you set it with omo remote disable. Turn on: omo remote
enable`). The bootstrap never turns the device service's switch on by itself: a switch turned off another way (the
OmO desktop app) stays off. `omo remote enable` turns remote sessions back on and clears the record:

```bash
omo remote enable
```

It runs the bootstrap first (`packages/omo-native/remote-bootstrap.ts`): it installs the pinned device service when
none runs, connects, and registers this omo's agent dir with it (the service only creates endpoints and delivery
consumers for agent dirs it knows). It then turns remote sessions on, links a sign-in the service has not seen (a sign-in made before the service was
installed), and installs and starts the always-on session host unit (see [Session host unit and cold wake](#session-host-unit-and-cold-wake)). Each step is idempotent, so running it
again changes nothing that is already in place. Signed out, it stops before anything is installed, with exit `3`.

`omo remote status` reads the result back. Besides the service's own state it shows this device's two units as the
service manager reports them (the session host unit: running or not, enabled, and whether its host is pinned; the
device service's unit; whether the device service's table names the session host for a cold wake) and the agent dir
omo registers. That line is the dir every omo start and `enable` register; `omo remote endpoints --json`
reads the service's actual registration list. `omo remote endpoints forget <agent-dir>` withdraws only a listed
absolute directory, preserves its files, and requires `--force` for the caller's own agent dir. With `--json`,
these commands return the SDK's `{kind, value}` or typed failure envelope. The status fields are the `local` object next to the
service's `Status` fields:

```json
{
  "local": {
    "session_host": { "unit": "omo-session-host.service", "state": "running", "enabled": true, "pinned": true },
    "device_service": { "unit": "omo-relay-daemon.service", "state": "running" },
    "cold_wake_entry": true,
    "agent_dir": "/home/me/.omo/agent"
  }
}
```

A unit `state` is `running`, `stopped`, `not_installed` or `unknown`; `pinned` and `cold_wake_entry` are `unknown` when
they could not be read. Windows has no session host unit, so `local` is absent there.

## What you need

- The same OmO account signed in on every device you want to reach. `omo remote` has no pairing
  command: it reaches the devices signed in to your account.
- The OmO device service set up and running on each device (see [Install and update](#install-and-update)).
- A plan that includes remote sessions. Without one, `omo remote status` shows `Plan required`.

## Before any command runs

Each command first runs `omo account show`. Signed out, a locked keychain or an unreadable sign-in
stops the command with one line saying what to do, and exit `3`
(`packages/device-service-core/src/account-state.ts`). Next the device service must be set up and
running on this device; otherwise the command says so and exits `3`.

## States

`omo remote status` reports one of these states (`packages/omo-native/remote-render.ts`), with an
`Action` line when there is something you can do:

| State | Shown as |
| --- | --- |
| `not_configured` | Not set up |
| `disabled` | Off |
| `sign_in_required` | Sign-in required |
| `plan_required` | Plan required |
| `keychain_locked` | Keychain locked |
| `connecting` | Connecting |
| `activation_pending` | Waiting for activation |
| `connected` | Connected |
| `offline` | Offline |
| `authorization_stale` | Reconnecting |
| `service_degraded` | Needs attention |
| `update_required` | Update required |
| `signed_out` | Signed out |

## Sessions

`omo remote sessions` lists the sessions on your other devices as `<device>/<session>` rows with a
title, state, project, device and last update. A row marked `(cached)` is the last copy kept for a
device that did not answer this time. When some devices did not answer, a closing line names them:
their rows may be missing or cached.

## Watching a session

`omo remote attach <device>/<session>` opens the session in the terminal UI on this device. You watch
it as it runs and can type into it: what you type is sent to the session's device, and a command that
device does not apply is shown as `<state>: <reason>` with the outcomes below
(`packages/omo-native/remote-attach.ts`).

## Command outcomes

These are the outcomes the device service's local API reports for a command sent to a remote session
(`packages/device-service-core/src/local-api/protocol-events.ts`). `omo remote attach` shows them for
input the session's device did not apply, and clients of the local API see the same words:

| Outcome | Meaning | Retry offered |
| --- | --- | --- |
| `queued` | not every part of the command is acknowledged yet | no |
| `transport_confirmed` | every part is acknowledged | no |
| `engine_dispatched`, `engine_applied`, `engine_stale` | what the session's device reported for it | no |
| `engine_refused (<reason>)` | the session's device refused it (`parts_conflict`, `peer_unauthorized`, `message_too_long`, `engine_capability_missing`) | no |
| `uncertain (<reason>)` | it may have been delivered and applied (`request_gone`, `no_receipt`, `engine_restarted`, `recipient_revoked`, `transport_expired`, `unconfirmed`) | no |
| `not confirmed` | the transport refused a part, so nothing was stored | yes |
| `not delivered: never_sent` | no part of it was ever written to the transport | yes |

A retry is offered only when the other device provably cannot hold the command, so a retry never
runs it twice.

The text of one command is limited to 1,000,000 characters and 3,000,000 bytes of UTF-8
(`packages/device-service-core/src/local-api/spec-proto.ts`).

## Install and update

An interactive `omo` start (a TUI session started by the `omo` launcher) runs the same bootstrap as
`omo remote bootstrap`, through the internal `omo __device-service-bootstrap --json` entry, in the background, once per process, in its own process with a 10-minute deadline
(`packages/omo-senpi/src/components/device-service/runner.ts`). It does not run under CI or in task
children, and `device_service.enabled: false` in `omo.json` turns it off. When you are signed in, it
connects to a running device service at the pinned version or newer; only when none runs, or the
running one is older, does it acquire the pinned version from
`https://get.omo.dev/<channel>/device-service/<version>/`, install it and connect
(`packages/device-service-core/src/bootstrap.ts`, `src/release/acquire.ts`). Before anything is
written:

- `checksums.txt` must carry a valid signature under the release key built into omo;
- every downloaded file must match its sha256 in `checksums.txt`;
- `latest.json` must name the pinned version, and its `min_engine_version` must not be newer than the
  engine omo ships with (otherwise: update OmO).

The verified files are then written to a staging directory under `<state dir>/bin/`. On macOS the
binary's code signature must verify there; a failure removes the staging directory. Only then is the
release moved into place as a whole under `<state dir>/bin/<version>/`. A download that
fails verification is not installed and the command says so. The state dir is `~/.omo/device-service`
(macOS and Linux) or `%LOCALAPPDATA%\OmO\device-service` (Windows).

An omo never installs a device service older than one already on the device. Before it downloads
anything, the install looks in `<state dir>/bin/` for a release newer than its own pin that still
passes the same checks (the signature over `checksums.txt`, each file's sha256, `latest.json` naming
that version and, on macOS, the binary's code signature). When it finds one, even a stopped one, it
leaves it in place and stops with `newer_installed`: the bootstrap's stop state, and the
`setup_failed` code `omo remote status --json` reports for a background setup
(`packages/device-service-core/src/release/installed.ts`, `src/background-setup.ts`). Update omo to
use that release. A newer directory that fails any check, such as an unsigned build, does not count.

Older omo builds could leave a KeepAlive LaunchAgent `ai.omo.primary-host` that ran
`omo host ensure` in a loop. Every bootstrap on macOS unloads it (`launchctl bootout`) and deletes
`~/Library/LaunchAgents/ai.omo.primary-host.plist`, signed in or not; no other agent is touched
(`packages/device-service-core/src/cold-wake/legacy-primary-host.ts`).

## Session host unit and cold wake

`omo remote bootstrap` (and the same bootstrap at every omo start) and `omo remote enable` install and start one fixed, always-on
per-user unit that runs the omo session host next to the device service, and record it in the device service's
service table as the only unit it may start for a cold wake: a message another device sends to a session that is
not running (`packages/device-service-core/src/cold-wake/`).

| | Linux | macOS |
| --- | --- | --- |
| Unit | systemd user unit `~/.config/systemd/user/omo-session-host.service`, enabled (`WantedBy=default.target`) | LaunchAgent `ai.omo.session-host`, `~/Library/LaunchAgents/ai.omo.session-host.plist` |
| Runs | `<omo> daemon run --pinned` (an npm launcher script under the runtime that ran it), with `OMO_CODING_AGENT_DIR` set to the agent dir the bootstrap registers and `PATH` as it was at install | same |
| Runs when | `Type=oneshot`, `TimeoutStartSec=300` (a hung start ends as failed), `StartLimitIntervalSec=0`, `KillMode=process`: at login and on every start | `RunAtLoad`, `AbandonProcessGroup`: at load and on every `launchctl kickstart` |
| Table entry | `OMO_RELAYD_SERVICES` entry `"omo": {"systemd_user": "omo-session-host.service", "senders": []}` in the drop-in `~/.config/systemd/user/omo-relay-daemon.service.d/50-omo-cold-wake.conf` | entry `"omo": {"launchd": "ai.omo.session-host", "senders": []}` in the device service's plist `EnvironmentVariables` |

`omo daemon run` ensures the host, which detaches, and exits. The unit runs it once per start: at login, on
every `omo remote bootstrap`, and on every cold wake (the device service starts the unit), so a host that ended is
started again when it is needed and a running one is reused. Nothing re-runs it on a timer. Stopping or
restarting the unit never ends the host or its sessions. `--pinned` makes the host it starts never idle-exit
(see [`omo daemon`](omo-daemon.md)); a host another omo already started is reused as it is, and once it
idles out the next run starts a pinned one.

The device service reads its table once, at start, so a changed table restarts it (Linux: `systemctl --user
restart omo-relay-daemon.service`; macOS: `launchctl bootout`, then `bootstrap` of `ai.omo.relay-daemon`).
Nothing is written and nothing restarts when the unit and the entry are already in place; a unit that is not
running is started. Other entries of the table are kept; a table that does not parse is left as it is, and the
command prints a notice instead. Nothing runs as root, and neither the unit's name nor its command can be
configured.

The device service's installer rewrites its macOS plist on every install and update, which drops the entry;
the next bootstrap (every omo start, or `omo remote bootstrap`) writes it back. The Linux drop-in survives an install.
On macOS the restart waits for launchd to unload the job before it bootstraps it again. OmO Desktop reinstalls the
device service when it stops, so a restart can race that reinstall: a job another writer loaded is never bootstrapped
over, and when the reinstalled plist's table no longer carries omo's change to the entry (read after the reload, and for
3 s after omo's own bootstrap; the entry is compared, not the table's bytes, so a writer that re-emits the table with its
own entries still counts as kept) the command prints a notice to quit or update OmO Desktop and run it again instead of
a launchd error or a false success.

`omo remote disable` disables and removes the unit and the entry, and while remote sessions are off,
`omo remote bootstrap` removes them again instead of installing them. Removing the unit also stops the host
it pinned (`omo daemon stop --drain`, so a running turn finishes first), because that host never idle-exits;
a host another omo started (no pin in its `env_keys`) is left to its own idle exit. A unit that cannot be set up prints one
notice on stderr and never changes the command's exit code or output. Windows has no session host unit.

## Windows notes

- The device service listens on a loopback TCP port that it publishes in `endpoint.json` in the state
  dir, instead of a socket file. A stopped service is reported as not running, not as a connection
  error.
- The state dir and its files are restricted to your Windows account (an access control list with
  only your user), set before anything is written.
- `omo remote attach` reaches the attach view over a named pipe derived from its private endpoint and
  secret.
