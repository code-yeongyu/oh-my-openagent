---
name: doriterm
description: "Uses the term-gateway tools (term_list, term_run, term_read, term_send, term_wait) to work in external hc terminals safely. Use when the user asks to list, start, read, send text to, or wait on a terminal through hc, mentions an hc terminal id, or hits an absent-hc refusal and needs install guidance instead of a workaround."
argument-hint: "<list | run <argv> | read <id> | send <id> <text> | wait <id>>"
metadata:
  short-description: Safe use of the hc terminal tools
---

# doriterm

Use this skill when the work happens in an external terminal owned by the `hc` binary, reached through the term-gateway tools. The plugin spawns `hc` as argv arrays only. Terminal state stays inside `hc`; this plugin keeps no terminal state of its own except the opener ledger described below.

## List before you run, and never invent an id

Call `term_list` before acting on any terminal you did not just open. A terminal id is only ever valid if it came from `term_list` output or from a `term_run` result in this conversation. Never guess, reuse a remembered, or construct an id. If an id is not in a fresh list, it does not exist for you yet.

`term_list` accepts optional `name`, `label`, and `status` filters. Each filter is a single token with no spaces and no leading dash, matched exactly against the listed entries after the list is returned. Entries carry `id`, and when `hc` reports them, `name`, `status`, `cwd`, `label`, and `pid`.

## The opener ledger

When `term_run` opens a terminal and `hc` returns an id, the gateway records that id in an opener ledger at `<dataDir>/term/ledger.json` (mode 0600, written atomically). The result reports `ledgerRecorded: true` when the record landed. The ledger stores ids and open metadata only: id, opened-at time, and optional name and cwd. It never stores command text.

Meaning of the ledger: it is the plugin's own receipt of which terminals this plugin opened. It is not a list of all `hc` terminals (use `term_list` for that), and it is not proof a terminal is still alive. A ledger entry with no matching `term_list` entry means the terminal is gone or `hc` state changed elsewhere. There is no tool that reads the ledger directly; do not invent one.

## Tool semantics

- `term_run` starts a command in a new terminal. Pass `argv` as an array of strings, or `command` plus optional `args`. Optional fields: `name`, `cwd`, `label` (single tokens, cwd may contain spaces but no leading dash or control characters) and `bg` for background. The command travels as argv elements only, never as a shell string, and is never echoed in the result or stored in the ledger.
- `term_read` reads terminal output for a known `id`. Optional `lines` keeps only the last N lines. Read output is text, not a state verdict: pair it with `term_list` status or `term_wait` before claiming a program finished.
- `term_send` sends `text` to a known `id`. The text is one argv element and is never echoed back. `wait: true` and `force: true` are passed through to `hc` as flags. Sending is acting: text goes to whatever program is reading that terminal, including a shell prompt or a password prompt the user did not expect you to answer. Send only text the user asked for or the task clearly requires.
- `term_wait` waits for a terminal to finish. Optional bounds: `timeoutMs` bounds the wait at the runner level and is not passed to `hc`; `children` is `any` or `all`; `marker` (also accepted as `outputMarker`) waits for output containing that text. The result carries the captured `output`, and when parseable, `terminalStatus` and `exitCode`.

## Scopes honesty

The landed term-gateway tools have no read-only scope split. Any caller that can call `term_list` can also call `term_run` and `term_send`. Do not describe `term_read` as safe because a scope protects it, and do not treat the absence of a refusal as permission. The protection that does exist is input shape: ids, names, and labels must be single tokens without spaces, leading dashes, or control characters, and commands are argv, never shell text. Refusals for malformed input come back as `{ ok: false, error, hint }` with the exact field named. Fix the argument named in the hint; do not work around it with a shell string.

## Absent-hc refusal means install guidance, not a workaround

When `hc` is not on PATH, every term tool refuses in the same shape:

```json
{
  "ok": false,
  "error": "hc binary not found on PATH",
  "missingBinary": "hc",
  "hint": "Install hc (herdr-core) via the upstream doriterm/herdr installer and make sure hc is on PATH, or set hcPath in the term-gateway config to the hc binary location."
}
```

This refusal is a result, not an exception and never a fake success. Do not retry in a loop, do not substitute a local shell, and do not report the terminal work as done. Report the missing binary and the hint to the user, and point to the `doriterm-setup` skill for the doctor and install stages. The gateway also exposes two service keys, `terminal-runtime` and `hc-client`, both backed by the same port; they are internal wiring for other features, not tools to call.

## Safe order of operations

1. `term_list` to see what exists and confirm the id you intend to use.
2. `term_run` only when a new terminal is actually needed, with argv, not a shell string.
3. `term_send` only to ids from step 1 or 2, with text the user asked for.
4. `term_read` to observe, `term_wait` to settle a finish claim, with a bounded `timeoutMs`.
5. On any refusal, follow its `hint` literally. On absent `hc`, stop and hand over to setup guidance.
