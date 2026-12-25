---
name: doriterm-ultimate
description: "Combines lanes, terminal backends, and mesh into one operator flow: probe a lane, pick the right backend (local session, remote, tmux pane, or hc terminal), act through the matching tools, and check mesh status without ever pairing from a tool. Use when the user wants end-to-end terminal and lane work across backends, asks which backend to use, or needs mesh status alongside terminal work."
argument-hint: "<lane ref | terminal id | mesh check>"
metadata:
  short-description: One operator flow across lanes, terminals, and mesh
---

# doriterm-ultimate

Use this skill when one job spans more than one surface: a lane to check, a terminal to drive, and possibly a mesh to verify. It composes the landed surfaces only. If a step needs a capability that is not listed here, say so plainly instead of inventing a tool name.

## Start with the entry checks

1. Run `doctor` (tool) or `omo-port doctor` (terminal) once. Read the per-binary lines for `hc`, `herdr`, `doriface-host`, and `gh`, then the single `terminal-runtime` line. This tells you which backends can work at all before you promise anything.
2. Run `lane_sessions` to list lanes across backends. Omit `backend` to try local, remote, tmux, and hc in that order; pass `backend` with one of `local`, `remote`, `tmux`, `hc` to force one. Unavailable backends are reported per backend with the reason, never faked as empty results.

Not landed in this build: the lane registry tools from the plan (`lane_start`, `lane_status`, `lane_report`, `lane_ready`, `lane_done`, `lane_checkpoint`) do not exist yet, and there is no `dori-lanes` feature file. Do not call them. The landed lane surface is `lane_sessions`, `lane_probe`, and `lane_read` from lane-runtime, used as described below.

## Probe before you act

`lane_probe` returns one probe word for a lane: `idle`, `working`, `waiting`, `blocked`, `done`, `error`, `unknown`, `shell`, or `gone`. Pass a target by `sessionID`, `ref`, `lane`, or `pane`, optionally narrowed by `backend` and `remote`. With no target, it probes the calling session. Backends are tried in order local, remote, tmux, hc, and the first that answers wins. When nothing answers, the refusal names the backends tried and why each failed. Treat that refusal as information, not as a reason to retry blindly.

`lane_read` returns a bounded transcript tail (optional `limit` or `lines`) as text plus the kept messages when the backend provides them. One honesty rule matters here: the remote-sessions port has no transcript read method in this build, so a remote read can refuse honestly even when `lane_probe` succeeded remotely. Report exactly that; do not describe a failed read as an empty transcript.

## Choosing the terminal backend

Pick by where the work actually lives, in this order of preference:

- Local session: the work is in a host session of this plugin. Use `lane_probe` and `lane_read` with the default backend order. Local probe state comes from the host session records plus prompt-gate activity, so `working` and `idle` reflect real session state. This microlith never dispatches prompts itself.
- Remote session: the work is on a configured remote (`remote` names it). Probe works through the remote-sessions port; reads may refuse as noted above. If the remote is unreachable, the backend attempt says so.
- tmux pane: the work is in a tmux pane. `lane_probe` and `lane_read` can use a tmux lane port when one is registered, and the report says when it is not. For direct pane work, the tmux tools are `tmux_status`, `tmux_capture`, and `tmux_send`. Sending keys into a pane is acting on whatever runs there, so confirm the pane identity first.
- hc terminal: the work is in an external `hc` terminal, or a new one must be opened. In lane-runtime the `hc` backend is presence-probe only; real pane operations belong to term-gateway. Switch to the `doriterm` skill flow: `term_list` first, `term_run` with argv only when a new terminal is needed, then `term_read`, `term_send`, and `term_wait` with a bounded timeout. Absent `hc` refuses with install guidance; hand that to the user via the `doriterm-setup` flow.

## Mesh and push pointers

Mesh status is read-only and needs no TTY: call `mesh_status` for enrolled devices, the roster record count, `doriface-host` presence and version, and any degraded reasons. Absent `doriface-host` is reported as degraded naming the missing binary, which is a setup item for `doriterm-setup`, not an error to work around.

Pairing and revoking always refuse in-plugin. `mesh_pair` and `mesh_revoke` return a refusal whose guidance names the TTY ceremony: run `omo-port mesh pair` or `omo-port mesh revoke` in a terminal. Joining is likewise a terminal ceremony: `omo-port mesh join`. Status is also available as `omo-port mesh status`. Secret material (pairing secret, join code) is entered on stdin in the terminal, never as a tool argument and never as a CLI flag; the CLI refuses secret-shaped flags outright. Never ask the user to paste a pairing secret or join code into a tool call, and never type one on their behalf.

Push subscriptions have no landed tool or CLI verb in this build. Do not invent a push tool name or claim a subscription succeeded. If the user asks for push, say it is not available in this build and offer the mesh and lane surfaces that do exist.

## The combined operator flow

1. `doctor`: confirm `hc`, `herdr`, `doriface-host`, and `gh` presence, and read the `terminal-runtime` choice (herdr preferred over hc when both are present).
2. `lane_sessions`: see every lane and which backends answered. Note unavailable backends and their reasons.
3. `lane_probe` on the target lane: get one honest probe word before reading or acting.
4. `lane_read` for a bounded tail when you need content, respecting the remote-read limit above.
5. If the work needs a real terminal, follow the `doriterm` skill on the `hc` backend (`term_list`, `term_run`, `term_read`, `term_send`, `term_wait`). If the work is a tmux pane, use the tmux tools named above.
6. `mesh_status` last, whenever machines beyond this one matter: report device counts, host presence, and degraded reasons, and point pairing or revoking to the `omo-port mesh` TTY ceremonies.
7. Close by stating what was verified live (probe word, read output, wait result, mesh counts) versus what was refused and why. A refusal with its reason and hint is a complete answer; a guessed success is not.
