# OMO, inside OpenCode. One plugin.

I took everything OMO does and rebuilt it as a single OpenCode plugin. Not a wrapper. Not a prompt pack with a logo on it. The actual machinery: Ultrawork, Mass-ULW, memory with a brain (Kibitzer included), computer use, teams, tasks, skills, the works. Forty eight small modules stitched into one plugin, because that's how you build things that survive contact with reality.

You type `ulw` and the agent stops acting like an intern. You type `mass-ulw` and it builds a dependency graph and runs the pieces in order. Your memories live in a real git repo with a validation gate in front of them. The computer tool drives a real Rust engine and asks you before it does anything destructive. Every claim in this paragraph is backed by a test in this repo. Run them. I did.

## Install

You need Bun and OpenCode (tested on 2.5.1; the v1 server path needs 1.18.29 or newer).

```bash
git clone https://github.com/0x-aleph-phi-phi-conjugate-null/omo-opencode-port.git
cd omo-opencode-port
bun install
bun build src/index.ts --outdir dist --target bun
mkdir -p ~/.config/opencode/plugin
printf 'export { default } from "%s/dist/index.js"\n' "$PWD" > ~/.config/opencode/plugin/omo-port.js
for d in assets/skills/*/; do ln -sfn "$PWD/$d" ~/.config/opencode/skills/$(basename "$d"); done
```

Restart OpenCode. Done. The plugin registers 226 tools (158 base + 68 Hermes-native), 5 agents, and 31 staged skills on its own.

Pair a device from a terminal before you use the remote or relay tools:

```bash
omo-port daemon pair
```

Pairing stays in the terminal. The `device_bootstrap` tool always refuses, and no secret goes through a tool argument. The daemon code in `src/daemon/` binds loopback by default. Cold wake starts the session host through a systemd user unit with `systemctl --user start <unit>` after your confirmation.

## Use it

Type `ulw` in chat and the full Ultrawork directive gets injected through one gated route. No repeated injections, no interrupting you mid-turn, no trigger-happy behavior when the word shows up inside a code block or a quote.

Type `mass-ulw` (or call the `workflow` tool) and your job becomes a DAG. Nodes run when their dependencies finish. Failures retry. Mid-flight steering is yours alone; the agent cannot quietly rewire a running workflow.

Memory needs no ceremony. Tell the agent to remember something and it writes to `~/.omo/agent/memory/agents/<agent>/repo`, a git-backed store validated by memory-core on every reflect and dream. Ask in a fresh session and it answers from memory, because the latest notes get pinned into context once per session.

Teams are off until you turn them on:

```jsonc
// ~/.omo/omo.jsonc
{
  "opencode": {
    "teams": { "enabled": true }
  }
}
```

Then `team_create`, `team_task_create`, and `team_send_message` work out of plain files under `.omo/teams/<name>/`. Mailbox files, tasklist, the lot. Kill the session mid-flight; the files are still there when you come back.

Computer use has three engines behind one tool: a simple NDJSON port protocol, the real Rust engine over its native protocol, and the full DesktopService stack. First-use download verifies SHA-256 before anything runs. Destructive actions need your explicit confirmation, background writes get denied, and stop/resume belong to you, not the model.

## What's inside

118 microliths (the original 48 -- keyword modes, planner (markdown-only, enforced in code), ulw-execute, ulw-research, ulw-loop, workflow-dag, orchestration, teams, goal, boulder, memory, kibitzer, computer-use, browser, account, sync, multi-account, skills-runtime, lsp, hashline, rules-injector, comment-checker, tmux, openclaw, telemetry, lifecycle (doctor, setup, update), fallback, isolation, device-relay-protocol, device-bootstrap, cold-wake, desktop-toolkit, browser-bridge, relay, remote-sessions, lane-runtime, term-gateway, dori-lanes, dori-gate, dori-watchers, dori-messenger, mesh-pairing, remote-exec, fleet, bunshin, mesh-vault, monitor, btw-side -- plus 70 Hermes microliths covering providers/auth, persistence, the agent loop, 68 native tools, skills, cron/kanban, gateways, media/browser/terminals, and CLI/TUI/dashboard surfaces).

226 tools (158 base + 68 Hermes-native). 31 staged skills, byte-identical to their OMO sources, staged by `script/build-assets.ts` with a sha256 check you can run yourself, plus the 185-skill Hermes corpus under `assets/skills-hermes/`. Six Ultrawork prompt variants, also byte-identical. If a behavior in here sounds reduced, check the tool description; the degradations are written down in the code, not hidden in marketing copy.

Sync is local and encrypted. Device keys come from memory-core's keyring, payloads travel HPKE-wrapped over a file transport, and a tampered blob fails verification before it touches your repo. The ceremonies that mint trust live in the companion CLI behind a TTY check, because phrases do not belong in tool arguments. Ever.

## The seven we brought back

The first census cut these seven units. The modules now sit in `src/features/`, with the queue and wake code in `src/daemon/`. Each one runs on an OpenCode surface or a plain OS call. None of them needs a Desktop app.

Remote sessions talk HTTP to each machine's own `opencode serve` instance. `remote_prompt` sends work and polls the session messages until the reply lands. Auth headers come from an environment variable named in config, and every result carries provenance so remote output never pretends to be local.

Relay and bunshin work goes through the companion daemon queue in `src/daemon/`. Envelopes land as files in the relay queue and stay there until the target machine picks the delivery up and acks it.

`desktop-toolkit` calls the host desktop directly instead of borrowing a Desktop app grant. It probes helpers such as xdotool and wmctrl for windows, xclip and wl-copy for the clipboard, and notify-send for alerts. Writes need your confirmation before anything runs, and `desktop_show_html` writes the page files the TUI widget reads.

`browser-bridge` attaches to a Chromium debugging endpoint on loopback only. It finds the endpoint through `/json/version`, talks CDP over WebSocket, and refuses any non-loopback host.

`device-bootstrap` keeps pairing out of tools. The bootstrap tool always refuses and points at the TTY ceremony in the install steps. The status tool checks account sign-in and probes for the daemon endpoint files, re-probing before it calls a slow daemon absent.

`cold-wake` starts a sleeping session host instead of pretending the machine is awake. The default path runs `systemctl --user start omo-port-session-host.service` after your confirmation. SSH and Wake-on-LAN paths live in the same module for hosts that systemd cannot reach.

`device-relay-protocol` signs relay envelopes with Ed25519 keys kept in `relay-keys.json` under the agent dir. Signing and verification run on node:crypto, and envelopes carry a 60 second TTL.

## Pages in the TUI

Pages land in `~/.omo/agent/pages/` as an HTML file and a JSON spec. The TUI plugin watches that directory and puts the latest page in the sidebar as terminal text, so a chart or table stays readable while work continues. The `omo-page` route opens the full page, with a terminal image when the spec carries one and the text view when it does not. The command palette entry is "OMO: open page".

## Dori compatibility

Dori lanes, gates, watchers, messenger, mesh, and the terminal substrate now run as microliths in this plugin on OpenCode surfaces. The waves landed in this order:

- **W0 guardrails:** the license gate is recorded in `DORI-LICENSE-GATE.md`. Doctor probes for `hc`, `herdr`, `doriface-host`, and `gh` reporting a missing binary as a warning instead of crashing, plus kernel helpers for typed errors and atomic file writes.
- **W1 lane-runtime and term-gateway:** `lane-runtime` probes local, remote, and tmux sessions behind one status vocabulary. `term-gateway` wraps the `hc` CLI for list, run, read, send, and wait. When `hc` is absent the term tools refuse and name the missing binary.
- **W2 dori-lanes:** lane registry, briefs, reports, checkpoints, and inbox files live under the agent data directory. `lane_start` refuses a brief without placement, `lane_ready` refuses without evidence, and `lane_done` checks the lane is ready and clean before it claims done.
- **W3 gate, watchers, and TUI:** `dori-gate` pins review receipts to an exact PR head and re-reads `Done =` signals at their sources before trusting them. `dori-watchers` runs the duty and hourly ticks from the companion daemon, with backlog and host guard predicates. The TUI lane board and footer status render from snapshot files.
- **W4 messenger and prompts:** `dori-messenger` sends through one dispatch tool for Telegram, Slack, and Discord, and tokens stay in token files, never in tool arguments. Inbound runs in the companion daemon: Telegram polling, Slack Socket Mode (app token ref), a Discord gateway watch with presence, shell-free argv bridge runners (`watchArgv`), and a webhook ingress (`POST /messenger/inbound/<platform>`, shared secret via `OMO_MESSENGER_WEBHOOK_SECRET`). `messenger_transcribe` executes the configured `sttArgv` shell-free through the default argv STT runner. The dori prompts (lead, review, lane-footer, duty, nudge) load from staged assets through one generic loader, and the `dori-mode` skill is a rewritten own asset. `/dori` is the entry command.
- **W5 mesh, push, and hardening:** `mesh_pair` and `mesh_revoke` refuse inside the plugin and point at the TTY CLI, which drives stock `doriface-host`. Push subscriptions live in the daemon, and needs-you transitions (a lane entering waiting/ready on a duty tick, or `POST /push/notify`) deliver real RFC 8291 Web Push notifications signed with VAPID keys read from env refs (`OMO_PUSH_VAPID_PRIVATE_KEY`, `OMO_PUSH_VAPID_PUBLIC_KEY`, `OMO_PUSH_VAPID_SUBJECT`); a 404/410 from a push service unsubscribes the dead record. Hardening added session migrate (OpenCode v2 shapes first, v1 fallback, staged targets persisted for fresh-process rollback) and the `doriterm` MCP claim.
- **W6 remote substrate:** `remote-exec` runs argv-only commands and hash-checked file transfers. `fleet`, `bunshin`, and `mesh-vault` add fanout classification, idempotent executor steps, and secret-ref-only vault reads.

Current counts: 118 microliths, 226 tools, 5 agents, 19 commands, 2 MCPs (`lsp` and `doriterm`), and 31 staged skills. `bun run script/prove-100.ts` reports 31 PASS and 0 FAIL against those counts.

License gate: see `DORI-LICENSE-GATE.md` in this package. Dori-superagent material is reimplemented here under SUL-1.0 terms. Doriterm code is AGPL-3.0-only and is not vendored into this plugin: `hc` and `doriface-host` run as external user-installed binaries, driven by CLI or loopback.

Honest limits: 39 of the 162 mapped Dori capabilities are impossible on OpenCode surfaces by design and stay out. They are app shells, pane and window layouts, VT rendering, message-stream chrome, embedded browser panes, push receiver UI, and similar host-owned surfaces. A refusal that names an absent `hc` or `doriface-host` binary is correct behavior on a machine without those binaries, not a broken tool. Live dogfood against a real host is complete; see `DOGFOOD-PLAN.md` in the port plan directory. Final gates after the gap-closure pass: 2005 pass / 2 skip / 0 fail on the green full run (under heavy machine load two heavy setup tests intermittently hit the 5s test timeout and pass individually), typecheck clean, prove 31 PASS.

Quickstart: start a lane with `lane_start` using a brief that names its placement, then `lane_report` as work lands, `lane_ready` only when evidence exists, and the gate tools for review and merge. Type `/dori` in chat for the command surface. Watcher control runs through the `duty_status`, `duty_stop`, and `duty_resume` tools. From a terminal, use `omo-port mesh` for pairing ceremonies and the `omo-port heavy` and `omo-port build` groups for heavy slots and build gates.

## Develop

```bash
bun test            # 2007 tests
bun run typecheck
bun run script/prove-100.ts
bun run script/build-assets.ts --check
```

`prove-100.ts` is the deterministic receipt: registry, tool census, skill and prompt hashes, CLI behavior, core wiring. It exits non-zero if reality drifts from the list.

One honest note on development installs: `bun install` in a fresh clone pulls the `@oh-my-opencode/*` core packages as workspace dependencies, so a dev checkout wants the sibling core packages next door. End users don't care; the built bundle in `dist/` is self-contained and the install above never touches the network after cloning.

No license file yet. Read the code, learn from it, ask before you ship it as your own.
