# HERMES-LICENSE-GATE - license record for the Hermes compat build

Status: binding gate record (Wave 0). Date checked: 2026-12-21.
Authority: `HERMES-PORT-PROMPT.md` non-negotiable 1 (this package).
Execution mode for this port (user directive, 2026-12-21): mass-ulw DAG
walked **sequentially, one agent at a time**; the agent count is not reduced.

Scope rule: record license identifiers, paths, and obligations only. No
license text is paraphrased beyond what the port decision needs.

## 1. Source clone (canonical)

- Directory: `/home/supreme/omo-oc/hermes-agent`
- Remote: `https://github.com/NousResearch/hermes-agent.git`
- HEAD at gate time: `4f81c377293` ("docs: urge authors and reviewers to
  preserve workflows across updates")
- Other local clones exist (`~/SUPREME/hermes-agent` @ `656a092e0c`,
  `~/SUPREME_PROJECTS/PROXY/hermes-agent` @ `a6364bfa0`) and are **not**
  the port source; they are stale relative to the canonical clone.

## 2. Root license - MIT, present and read

- File: `/home/supreme/omo-oc/hermes-agent/LICENSE`
- Identifier: **MIT** ("MIT License", "Copyright (c) 2025 Nous Research").
- `pyproject.toml`: `license = "MIT"`, `license-files = ["LICENSE"]`,
  49 exact-pinned direct dependencies, `requires-python >=3.11,<3.15`.
- Root `package.json`: `"license": "MIT"`.

Port decision under MIT: Hermes code, prompts, and skills may be copied,
modified, and redistributed with the copyright notice and permission
notice preserved in all copies or substantial portions. This is materially
different from the Dori gate (SUL-1.0 / AGPL-3.0-only, see
`DORI-LICENSE-GATE.md`): verbatim MIT lifts are permitted here with
notices, but the port still prefers clean microlithic reimplementation
where OpenCode surfaces differ, recording provenance per module.

## 3. Fork notice with teeth (read in the same LICENSE file)

"Third-Party Credentials and Fork Notice": open-source forks and
redistributions of Hermes Agent need **their own Google Cloud OAuth
client** and must not reuse Nous Research's Google Cloud OAuth Client ID;
a fork's own OAuth client will not get "Connect with Gemini" access unless
approved by Google.

Port consequence: any Gemini/Google sign-in flow ported here must use a
client owned by this project, supplied by the user via secret ref. Nous's
client id is never shipped. This is a ledger row, not a footnote.

## 4. Sub-package licenses found (depth <= 4, excluding node_modules)

Per-skill/plugin LICENSE files exist under, among others:

- `plugins/hermes-achievements/LICENSE`, `plugins/security-guidance/LICENSE`
- `skills/creative/humanizer/LICENSE`, `skills/productivity/pdf/LICENSE`,
  `skills/productivity/microsoft-office/LICENSE`
- `optional-skills/creative/{ai-presenter-video,anatomy,auteur,dream-loop,ip-as-logo,mono-color,system-atlas}/LICENSE*`
- `optional-skills/software-development/{ast-grep,pr-lens}/LICENSE*`
- `optional-skills/web-development/scrollcraft/LICENSE.txt`
- `apps/desktop/public/licenses/` (directory)

Each is inventoried in the Phase 0 census; until a file's own license is
read, its content is treated as **do-not-lift** (reimplement or skip
staging). Root MIT covers the repo; a nested LICENSE governs its subtree
where it conflicts.

Third-party runtime dependencies (49 pinned Python deps in
`pyproject.toml`, plus JS deps in `package.json` workspaces) are **not**
vendored by this port: they are reached as user-installed runtimes/binaries
behind argv-only adapters, doctor-probed by name, loudly refused when
absent. Their licenses ride with their own distributions.

## 5. Release-gate checklist

- [ ] Copyright (c) 2025 Nous Research + MIT permission notice shipped
      wherever Hermes material (code, prompts, skills) is included.
- [ ] No Nous Google Cloud OAuth Client ID anywhere in this package;
      Gemini flows take a user-owned client via secret ref.
- [ ] Every nested-LICENSE subtree read before any lift from it; lifts
      carry that subtree's license + notice.
- [ ] No third-party dependency source vendored; external runtimes are
      probed by exact name and refused loudly when missing.
- [ ] This package's own license posture recorded before any release
      (carried over from `DORI-LICENSE-GATE.md` section 3: `"private": true`,
      no `license` field today).

## 6. Deviations and limits

- License texts were read from the canonical local clone only; upstream
  was not fetched (no need: the clone is current to 2026-12-21).
- `apps/` (7513 py/ts/tsx/md files incl. desktop app + vendored trees)
  was counted but not license-audited file-by-file in Wave 0; the desktop
  app surface is ledgered in Phase 0 like everything else.
- Nothing was copied into this plugin by producing this gate.
