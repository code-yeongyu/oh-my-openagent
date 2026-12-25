---
name: doriterm-setup
description: "Explains and runs the doctor and setup stages for the external binaries hc, herdr, doriface-host, and gh: what each probe checks, what warn lines mean, and how the herdr-over-hc runtime choice is made. Use when the user asks to set up doriterm support, check why hc or herdr is missing, interpret doctor output, or install one of these binaries."
argument-hint: "[doctor | setup | binary name]"
metadata:
  short-description: Doctor and setup stages for external terminal binaries
---

# doriterm-setup

Use this skill when the terminal substrate binaries (`hc`, `herdr`, `doriface-host`, `gh`) need checking or installing, or when doctor output mentioning them needs explaining. These binaries are external programs the user installs. This plugin only probes for them.

## Probe-only posture

Doctor checks presence and version. It never installs, downloads, updates, or bundles any of these binaries, and neither does setup. Shipping binaries inside this plugin distribution is out of scope by design: each binary comes from its own upstream installer, invoked as-is by the user, with the binary directory placed on PATH afterwards (or, for `hc` specifically, pointed at by the term-gateway `hcPath` config). Update stays print-only for the same reason: `update_status` and `omo-port update` only report status and name upstream as the updater of record.

How a probe works, per binary:

1. Scan PATH for an executable file with that name.
2. If present, ask it for its version with argv only (`--version`, falling back to `-V`), with a short timeout, and keep a cleaned one-line version string.

There is no shell involved and no config file is modified by probing.

## Running doctor

Use the `doctor` tool in-plugin, or `omo-port doctor` in a terminal (`--json` returns the raw report). Each external binary gets its own check line:

- Present: `hc: present at <path> (version <x>)`, where `<x>` may read `version unknown` when the binary answered no version text. Present means found and runnable for a version call. It does not mean the version supports every feature you need.
- Absent: `<name>: not found on PATH (optional external binary; doctor continues)` with status `warn`. Absent is never a doctor failure. The report `ok` stays true unless a core check (config, engine, staged skills, exclusions) fails. A warn means the features that need that binary will refuse at call time with their own guidance, as the term tools do when `hc` is missing.

The four probed binaries and what each unlocks:

- `hc`: the term-gateway tools (`term_list`, `term_run`, `term_read`, `term_send`, `term_wait`). Absent `hc` makes those tools refuse with an install hint.
- `herdr`: the fuller terminal runtime. Its presence changes the runtime choice line below.
- `doriface-host`: mesh ceremonies. Absent host shows up in `mesh_status` as degraded, naming the binary, not as a crash.
- `gh`: probed because the review and gate work depends on it. Absent `gh` is a doctor warn; gate operations that need it will say so when called.

Doctor also reports messenger token references as configured or not configured (env var names only, never values). That line answers "is a token file reference set up", not "does the token work".

## The terminal runtime choice line, simply

Doctor prints one `terminal-runtime` line:

- `herdr selected (herdr and hc present; herdr preferred over hc)`: both binaries are on PATH, and herdr is chosen.
- `herdr selected (herdr present, hc absent)`: herdr alone is chosen.
- `hc selected (hc present, herdr absent)`: hc alone is chosen.
- `terminal runtime: none selected (neither herdr nor hc found on PATH)`: status `warn`, no terminal backend available.

The rule is a fixed preference order based on presence only: herdr first, then hc. It is not a version comparison and it does not pick the newer binary. Simply put: if the fuller herdr runtime is installed, the port treats herdr as the terminal runtime and hc as the fallback; if only hc is installed, hc is the runtime. Lane probing follows the same order when it checks the `hc` backend.

## Setup stages

`setup_plan` in-plugin, or `omo-port setup` in a terminal, returns the setup plan with run or skip per stage. Preview without a terminal using `omo-port setup --dry-run`; a real setup run requires a TTY and refuses without one. The current stages are:

- `detect`: always runs, finds existing configuration and sources.
- `credentials`: runs when an account source is selected. OAuth tokens are never imported; sign in fresh on this device instead.
- `assets`: runs when skills or MCP assets are selected.
- `providers`: runs when an account or model source is selected.
- `model-choices`: runs when a model source is selected.

There is no binary-install stage in this plan, and that is deliberate. Installing `hc`, `herdr`, `doriface-host`, or `gh` is a step the user runs with the upstream installer for that binary, outside this plugin. Your job in setup guidance is sequencing: run the upstream installer, confirm the binary is on PATH, re-run `doctor`, and read the per-binary lines and the `terminal-runtime` line back to the user before declaring the terminal substrate ready.

## Reading a setup result back

Report, in order: which binaries doctor found (with path and version when present), which are warn-only absences, the single `terminal-runtime` choice line in plain words, and the next user action for each missing binary (run its upstream installer and put it on PATH, or set `hcPath` for `hc`). Never claim a binary is installed because a stage ran. Only a doctor pass line after the install proves presence.
