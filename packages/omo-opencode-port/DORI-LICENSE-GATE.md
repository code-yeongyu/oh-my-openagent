# DORI-LICENSE-GATE - Wave 0 license record for the Dori compat build

Status: binding gate record (Wave 0, node w0-license). Date checked: 2026-12-13.
Authority: `.omo/plans/omo-opencode-port/DORI-COMPAT-PLAN.md`, section 2.1
("License decisions (binding, Wave 0 records them as the gate)"), adopted here
without change to the decisions. Section 2 of this file records what was
actually found on this machine on the date above. Section 5 records every
deviation and gap honestly, including where a license was read upstream
rather than from a local install copy.

Scope rule for this file: no source code from either research repo is copied
into this plugin. License terms below are paraphrased; only license
identifiers, file paths, sizes, version strings, and first-line
identification of license texts are recorded.

## 1. Decisions adopted (plan section 2.1)

### 1.1 dori-superagent - SUL-1.0, reimplement by default

License: Sustainable Use License 1.0 (SUL-1.0). Paraphrased terms as stated
in plan section 2.1 and confirmed against the license text in section 2.1
below: non-exclusive, royalty-free, non-sublicensable, non-transferable;
internal-business or non-commercial/personal use only; distribution only
free of charge for non-commercial purposes; licensor notices preserved and
modified copies prominently marked; patent grant terminates on an
infringement claim; violation terminates the license (30-day cure, once,
then permanent on a further violation). Commits before `ba96abf` were MIT
(plan statement; see the verification limit in section 5). The root
`package.json` of dori-superagent is also SUL-1.0.

Decisions:

- **Reimplement by default.** The reasons are architectural, not license
  compulsion: pane-typing delivery would violate this plugin's prompt-gate
  invariant, timers belong in the companion daemon, and the state layout
  integrates with this plugin's kernel.
- **No verbatim lift in this plan.** Verbatim lift would be permitted only
  with the SUL header plus a modified notice per file. This plan lifts no
  source file verbatim. Spec facts (placement grammar, the column-zero
  verdict shape, the done-signal grammar, the lane-key regex, and the
  0/2/3/4/64 exit-code dialect) are reimplemented from docs and pinned by
  behaviour tests.
- **Prompts and skill prose are rewritten in our own words** under
  `assets/prompts/dori/` plus the staged `dori-mode` skill. Prompt prose
  has no automated-test seam; verification is QA-by-read plus the CLI/tool
  behaviour the prose names.
- **Release gate, not code gate:** commercial distribution or use beyond
  the SUL grant needs a Sisyphus Labs license.

### 1.2 doriterm - AGPL-3.0-only, no vendoring

License: GNU Affero General Public License version 3, only (AGPL-3.0-only).
Strong copyleft: derivative or combined works must be licensed under the
AGPL with source available, and network use must offer source (AGPL
section 13). SUL-1.0 and AGPL-3.0 cannot both govern one shipped combined
work, because SUL forbids commercial distribution and sublicensing while
the AGPL requires free distributability. Vendoring any doriterm code
(host, crypto, mesh, protocol, UI, ghostty-wasm build), assets, headers,
or wire constants copied from code would contaminate this plugin.

Decisions:

- **External binary only, or clean-room reimplementation from public docs**
  (`README.md`, `docs/transport.md`, `docs/architecture.md`) with fresh
  code. Permitted shapes: (1) run stock `doriface-host`/`hc` as installed
  user binaries and drive them by CLI/loopback (mere aggregation over a
  process boundary); (2) a clean-room engine behind the counsel/legal
  gate, with provenance recorded before code lands.
- **Shipping doriterm binaries inside our distribution is out.** Users
  install them through doriterm's own installers; the setup stage invokes
  the upstream signed installer as-is, and our update path stays
  print-only.
- The `@wterm/*` Apache-2.0 status inside doriterm does not change
  doriterm's own AGPL files.
- The relay server is a private repo (not in the clone); only its contract
  is public. It is consumed solely through the host binary. Self-hosted
  relay-server mode is therefore not a core-wave deliverable.

### 1.3 herdr, herdr-core (`hc`), and `gh` binaries - probe-only

Neither research clone contains these projects' license texts (verified
locally in section 2). Decision: **presence-probe only** in core waves.
Bundling, downloading, or redistributing any of them is blocked until
their licenses are read and recorded in Wave 0 (this file is that record;
identifiers read upstream are recorded in section 2, with the limits in
section 5). The probe-only posture in core waves is unchanged by this
record alone; any future bundling needs a separate recorded decision plus
the notice obligations of the applicable license. `gh` is a hard
dependency of the gate cluster only, doctor-checked. `hc` floor from the
plan: protocol measured against 0.1.17, dev floor 0.1.22 or later; no
windows-arm64 `hc` build exists (x64 emulation path).

## 2. Findings (checked 2026-12-13)

Method: read the root `LICENSE` files (head and tail) and `package.json`
license fields in both clones; listed every license-like file to depth 3
and in full-tree filename searches; ran `which`/`command -v` and
`--version` probes for `hc`, `herdr`, `doriface-host`, and `gh`; searched
the install locations of the binaries that are present (`~/.local/bin`,
`~/.local/state/herdr`, `/usr/bin`, `/usr/share/doc/github-cli`) for
license texts; fetched upstream `LICENSE` files from the repository URLs
linked in the clones' READMEs. Absent below means absent, not assumed.

### 2.1 dori-superagent clone - PRESENT, read, SUL-1.0

- Directory present: `/tmp/opencode/dori-research/dori-superagent`
  (git remote `https://github.com/sisyphuslabs/dori-superagent.git`,
  HEAD `9c3b095`, shallow clone of depth 1).
- License file present and read: `/tmp/opencode/dori-research/dori-superagent/LICENSE`
  (3974 bytes). It opens with a portions notice (third-party components
  under their own licenses) followed by the "Sustainable Use License",
  "Version 1.0", with Acceptance, Copyright License, Limitations, Patents,
  Notices, Termination (30-day cure, once), No Liability, and Definitions
  sections. This matches the plan's paraphrase in section 1.1.
- `package.json` license field: `"license": "SUL-1.0"`.
- License id: **SUL-1.0**. Status: present locally and read.

### 2.2 doriterm clone - PRESENT, read, AGPL-3.0-only

- Directory present: `/tmp/opencode/dori-research/doriterm`
  (git remote `https://github.com/sisyphuslabs/doriterm.git`,
  HEAD `1963913` "chore(release): v0.1.53 (#3764)", shallow clone).
- License file present and read: `/tmp/opencode/dori-research/doriterm/LICENSE`
  (34524 bytes). First lines identify the "GNU AFFERO GENERAL PUBLIC
  LICENSE", "Version 3, 19 November 2007" (Free Software Foundation).
  The "How to Apply" appendix at the tail uses the usual "either version 3
  of the License, or (at your option) any later version" boilerplate;
  the binding identifier is the package field below.
- `package.json` license fields: root `package.json` declares
  `"license": "AGPL-3.0-only"`, and the same declaration was found in
  20 `package.json` files across `packages/` and `apps/` (client, crypto,
  ghostty-wasm, mesh, policy, protocol, relay-client, sentry, telemetry,
  telemetry-schema, ui, vault, desktop, get, host, landing, mobile,
  push-bridge, web, plus the root). License id: **AGPL-3.0-only**.
  Status: present locally and read.
- Sub-package notices found (these cover third-party or vendored parts;
  they do not relicense doriterm's own AGPL files):
  - `packages/protocol/schema/LICENSE` (11357 bytes): Apache License
    Version 2.0 text.
  - `packages/ghostty-wasm/NOTICE`: identifies Ghostty libghostty-vt
    sources (tag v1.4.0, patched) under the MIT License; the directory
    `packages/ghostty-wasm/licenses/` holds an `Apache-2.0.txt`. The
    `ghostty-wasm` package itself declares AGPL-3.0-only and depends on
    `@wterm/ghostty` 0.6.1 (its `package.json` dependency entries),
    consistent with the plan's note that `@wterm/*` Apache-2.0 status
    does not change doriterm's AGPL files.
  - `packages/ui/NOTICE` and `packages/ui/NOTICES.md`: terminal colour
    palettes from iTerm2-Color-Schemes under MIT, and agent marks from
    Simple Icons (CC0-1.0), Lucide (ISC), and similar upstream sources,
    tabulated per mark. The `packages/ui/` package itself declares
    AGPL-3.0-only.
  - Font license files under `packages/ui/src/styles/fonts/` and
    `apps/landing/public/fonts/` (per-font texts). No action needed for
    this gate beyond the no-vendoring rule.
- The relay server source is not in this clone (no relay-server tree;
  only `relay-pin.json`/`relay-token.json` at the root and relay tests).
  Consistent with the plan statement in section 1.2.

### 2.3 `hc` (herdr-core) - ABSENT locally; upstream LICENSE read, Apache-2.0

- `command -v hc`: not found on PATH. No `hc` binary was found under
  `~/.local/bin`, `/usr/local/bin`, or `~/bin` in the searches run.
  Version probe: `hc: command not found`. Local license text: **absent**
  (no binary installed to carry one).
- Upstream read 2026-12-13: the doriterm README links herdr-core at
  `https://github.com/herdrdev/herdr-core`. That repository's `LICENSE`
  file on its default branch (`master`) was fetched and read: Apache
  License Version 2.0 text. License id: **Apache-2.0**.
- Status: license read upstream and recorded here; binary absent on this
  machine, so no installed-build version could be probed. Probe-only
  posture stands (section 1.3); the `hc` version floor in the plan
  (measured 0.1.17, dev floor 0.1.22 or later) is a plan fact, not
  something this machine could confirm today.

### 2.4 `herdr` - PRESENT locally (0.7.5); no local license text; upstream read, Apache-2.0

- `command -v herdr`: `/home/supreme/.local/bin/herdr`.
  `herdr --version`: `herdr 0.7.5`. The file is a 21315048-byte ELF
  x86-64 executable dated Aug 2.
- Local license text: **absent**. No license file sits beside the binary
  in `~/.local/bin`; `~/.local/state/herdr` contains only an
  `agent-detection` directory; common doc/share locations
  (`~/.local/share/herdr`, `/usr/share/doc/herdr`, `/usr/share/herdr`)
  do not exist. `herdr license` answers "unknown command: license". A
  `strings` probe of the binary for license identifiers (MIT/Apache/GPL/
  SPDX/copyright phrasings) found no clear license text; the only
  repository URLs embedded are dependency URLs (`clap-rs/clap`,
  `ziglang/zig-bootstrap`).
- Upstream read 2026-12-13: the dori-superagent README links herdr at
  `https://github.com/herdrdev/herdr`. That repository's `LICENSE` file
  on its default branch (`master`) was fetched and read: Apache License
  Version 2.0 text, and the repository page lists an "Apache-2.0
  license" resource with a license section naming the Apache License
  2.0. License id: **Apache-2.0**.
- Status: license read upstream and recorded here; local install copy
  carries no license text. Probe-only posture stands (section 1.3).

### 2.5 `doriface-host` - ABSENT locally; source repo is AGPL-3.0-only

- `command -v doriface-host`: not found on PATH. No `doriface-host`
  binary was found under `~/.local/bin`, `/usr/local/bin`, or `~/bin`.
  Version probe: `doriface-host: command not found`.
- License evidence: the host is part of the doriterm repo above;
  `apps/host/package.json` declares `"license": "AGPL-3.0-only"`, and
  the repo-root AGPL-3.0 license text was read (section 2.2). No
  installed binary exists on this machine to version-probe, so the
  license id rests on the source repo's declaration. License id:
  **AGPL-3.0-only** (by source-repo declaration). Status: text present
  and read in the clone; binary absent.

### 2.6 `gh` (GitHub CLI) - PRESENT locally (2.106.1); no local license text; upstream read, MIT

- `command -v gh`: `/usr/bin/gh`. `gh --version`:
  `gh version 2.106.1 (2026-12-04)`.
- Local license text: **absent**. There is no `/usr/share/doc/gh/`
  directory; `/usr/share/doc/github-cli/` contains only a `README.md`
  with no license text. The man pages `gh-licenses(1)` etc. exist under
  `/usr/share/man/man1/` but are command documentation, not a license
  text for the binary.
- Upstream read 2026-12-13: `https://raw.githubusercontent.com/cli/cli/trunk/LICENSE`
  was fetched and read: "MIT License", "Copyright (c) 2019 GitHub Inc.",
  with the standard permission and notice-preservation conditions.
  License id: **MIT**.
- Status: license read upstream and recorded here; local install copy
  carries no license text. Probe-only posture in core waves stands
  (section 1.3); `gh` remains a doctor-checked hard dependency of the
  gate cluster only.

### 2.7 Presence-probe summary (2026-12-13, re-probed 2026-12-20, this machine)

| Binary | `command -v` result | `--version` probe | License text at install location |
|---|---|---|---|
| `hc` | `/home/supreme/.local/bin/hc` (not found on 2026-12-13) | `hc 0.1.22` | absent; upstream Apache-2.0 read |
| `herdr` | `/home/supreme/.local/bin/herdr` | `herdr 0.7.5` | absent; upstream Apache-2.0 read |
| `doriface-host` | `/home/supreme/.local/bin/doriface-host` (not found on 2026-12-13) | `doriface-host 0.1.54` | absent; source repo AGPL-3.0-only read |
| `gh` | `/usr/bin/gh` | `2.107.0 (2026-12-10)` | absent (`/usr/share/doc/github-cli/README.md` only, no license); upstream MIT read |

## 3. Release-gate checklist

All boxes unchecked at record time; each must be verified before any
release that carries Dori-compat work. This checklist is the release gate
named in plan section 2.1, not a code gate.

- [ ] No doriterm source code, assets, headers, or wire constants copied
  from code appear in this plugin (AGPL-3.0-only, section 1.2). Any
  clean-room engine work has provenance recorded (public docs used,
  authors, dates) and has passed the counsel/legal gate before code lands.
- [ ] No dori-superagent source file is lifted verbatim. If that ever
  changes, each lifted file carries the SUL header plus a prominent
  modified notice, and licensor notices are preserved.
- [ ] All prompt and skill prose in `assets/prompts/dori/` and the staged
  `dori-mode` skill is rewritten in our own words (no copied prose).
- [ ] Commercial distribution or use beyond the SUL-1.0 grant is covered
  by a Sisyphus Labs license for dori-superagent material, **or** the
  release is confirmed to stay inside the SUL grant (internal-business or
  non-commercial/personal use; distribution only free of charge for
  non-commercial purposes). This package currently declares no license
  field (`"private": true`, no `license` key in
  `packages/omo-opencode-port/package.json`), so this item is open until
  a license posture for this package itself is recorded.
- [ ] No `hc`, `herdr`, `doriface-host`, or `gh` binary is bundled or
  redistributed inside our distribution. Users install them through
  their own upstream installers; setup invokes the upstream signed
  installer as-is; our update path stays print-only.
- [ ] Doctor/setup surfaces only presence-probe and version-probe these
  binaries in core waves (never download them silently), and `gh` is
  required only by the gate cluster.
- [ ] If a future decision ever bundles `herdr`/`hc` (Apache-2.0) or
  `gh` (MIT), the license text and required notices are included in the
  distribution (Apache-2.0 redistribution conditions; MIT notice
  preservation), and the decision is recorded in this file first.
- [ ] The relay server is consumed only through the host binary; no
  self-hosted relay-server deliverable is claimed in core waves.

## 4. Evidence index

Local clones and files read (2026-12-13):

- `/tmp/opencode/dori-research/dori-superagent/LICENSE` (3974 bytes) and
  `package.json` (`"license": "SUL-1.0"`); README herdr/herdr-core links.
- `/tmp/opencode/dori-research/doriterm/LICENSE` (34524 bytes), root and
  sub-package `package.json` license fields (20 files, all
  `AGPL-3.0-only`), `packages/protocol/schema/LICENSE`,
  `packages/ghostty-wasm/NOTICE` and `packages/ghostty-wasm/licenses/`,
  `packages/ui/NOTICE`, `packages/ui/NOTICES.md`; README herdr-core link.
- Install locations searched: `/home/supreme/.local/bin/herdr` (binary
  only, no adjacent license), `/home/supreme/.local/state/herdr/`
  (agent-detection only), `/usr/bin/gh`, `/usr/share/doc/github-cli/README.md`
  (no license text), `/usr/share/man/man1/gh-licenses.1.gz` (man page,
  not a license text).
- Plan: `/home/supreme/omo-oc/.omo/plans/omo-opencode-port/DORI-COMPAT-PLAN.md`
  section 2.1 (lines 140 to 189 in the copy read).

Upstream license texts fetched and read (2026-12-13):

- `https://raw.githubusercontent.com/cli/cli/trunk/LICENSE` - MIT,
  Copyright (c) 2019 GitHub Inc.
- `https://raw.githubusercontent.com/herdrdev/herdr/master/LICENSE` -
  Apache License Version 2.0 (default branch is `master`; the same path
  on `main` returned 404). Repository page
  `https://github.com/herdrdev/herdr` also lists Apache-2.0.
- `https://raw.githubusercontent.com/herdrdev/herdr-core/master/LICENSE` -
  Apache License Version 2.0 (repository page likewise lists Apache-2.0
  and notes `hc --licenses` prints third-party licenses when installed).
- `https://raw.githubusercontent.com/sisyphuslabs/dori-superagent/ba96abf/LICENSE` -
  SUL-1.0 text (see deviation D1).

## 5. Deviations, gaps, and limitations

- **D1 - `ba96abf` predecessor claim not locally verifiable.** Both
  research clones are shallow (depth 1), so local git history cannot
  confirm the plan's statement that commits before `ba96abf` were MIT.
  The upstream `LICENSE` at commit `ba96abf` was fetched and is already
  the SUL-1.0 text, which is consistent with `ba96abf` being the switch
  commit, but the predecessor MIT claim itself rests on the plan, not on
  locally inspected history. The binding fact for this gate (current
  license is SUL-1.0) is verified both locally and upstream.
- **D2 - Upstream reads are not local install copies.** For `herdr`,
  `hc`, and `gh`, the license identifiers above (Apache-2.0, Apache-2.0,
  MIT) were read from the upstream repositories on 2026-12-13. No local
  install location on this machine carries a license text for any of
  them. The installed builds probed here (`herdr 0.7.5`, `gh 2.106.1`)
  may predate current upstream `master`/`trunk`; their license identity
  is asserted by upstream correspondence, not by a text shipped beside
  the binary. `hc` and `doriface-host` are not installed at all, so no
  version or installed-build license could be probed for them.
- **D3 - First upstream fetch used the wrong branch.** Initial fetches
  of the herdr and herdr-core LICENSE files used the `main` branch path
  and returned 404. Both repositories use `master` as the default
  branch; the `master` fetches above are the recorded reads.
- **D4 - Web search unavailable during this lane.** The web-search tool
  returned an HTTP 402 failure on both queries run for this lane.
  Upstream findings were therefore obtained by direct fetches of URLs
  linked from the clones' own READMEs (plus the well-known `cli/cli`
  LICENSE path), not by search results. No claim in section 2 depends
  on an unverified search snippet.
- **D5 - This package has no declared license.** `packages/omo-opencode-port/package.json`
  is `"private": true` with no `license` field. The SUL commercial-use
  release gate (section 3) therefore cannot be closed by pointing at
  this package's own declared license; it needs an explicit license
  posture recorded before any commercial distribution.
- **D6 - AGPL "only" rests on package fields, not the license appendix.**
  The doriterm root `LICENSE` is the standard AGPL version 3 text whose
  appendix boilerplate says "either version 3 ... or (at your option)
  any later version". The binding "only" comes from the declared
  `"license": "AGPL-3.0-only"` in the root and 19 sub-package
  `package.json` files. The gate adopts AGPL-3.0-only as declared; if
  doriterm ever redeclares, this record must be updated.
- **D7 - Nothing was copied and nothing else was written.** Producing
  this file copied no source code, prompts, or assets from either repo
  into this plugin, and this lane wrote only this file (plus read-only
  probes). The forbidden shared files (`src/index.ts`,
  `src/features/index.ts`, `test/census.test.ts`, `script/prove-100.ts`,
  `src/cli/main.ts`, `src/daemon/server.ts`) were not touched.
