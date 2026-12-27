# shared-skills - Cross-Harness SKILL.md Bundle

Hand-written skills shared by the OpenCode, Codex and Senpi editions. Each skill is `skills/<name>/SKILL.md` (frontmatter `name` and a single-line `description` with triggers) with optional `references/`, `scripts/` and `agents/openai.yaml`. SKILL.md is a router; the detail lives in `references/`.

`sharedSkillsRootPath()` in `index.mjs` returns the absolute `skills/` path. It probes several relative locations nearest-first, because the module is inlined into bundles that land in different directories.

## How a skill reaches each edition

| Edition | Path |
|---------|------|
| OpenCode | `skills-loader-core` reads `skills/` at runtime with scope `shared`. `bun run build:shared-skills-assets` also copies it verbatim into `dist/skills` for local builds; npm ships only `packages/shared-skills/skills` (#15400). |
| Codex | `packages/omo-codex/plugin/scripts/sync-skills.mjs` copies component-owned skills first, skips shared skills of the same name, then rewrites the rest for Codex and writes `agents/openai.yaml` metadata |
| Senpi | `packages/omo-senpi/plugin/scripts/sync-skills.mjs` rewrites the shared text for Senpi. Skills in `packages/omo-senpi/skills/` replace shared ones of the same name. |

- `ulw-plan` is maintained by hand in three places: here, in `packages/omo-codex/plugin/components/ultrawork/skills/ulw-plan/` and in `packages/omo-senpi/skills/ulw-plan/`. Keep them in step; no sync copies between them.
- Senpi's `ulw-research` takes `scripts/` and the listed references from here byte-for-byte; see [`skills/ulw-research/AGENTS.md`](skills/ulw-research/AGENTS.md).
- Skills with the `lcx-` prefix are Codex-only and live in `packages/omo-codex/plugin/components/lcx/skills/`.
- `skill-source-filter.mjs` decides what the Codex and Senpi syncs leave out: tests, caches and source metadata.

## Skills with their own runtime

- `browser`: `stage-omowright-runtime.mjs` bundles the root `omowright` devDependency into the gitignored `skills/browser/runtime/omowright/` at build and prepack time; `--check` tests freshness. Every other skill that needs a browser routes through `skills/browser/scripts/omowright.mjs`.
- `ultimate-browsing`: `engine/` is a pinned, locally changed snapshot of an upstream Python project. Read [its version policy](skills/ultimate-browsing/engine/AGENTS.md#upstream-baseline-and-version-policy) before you change or re-import it.
- [`ast-grep`](skills/ast-grep/AGENTS.md), [`coding-agent-sessions`](skills/coding-agent-sessions/AGENTS.md), [`ulw-research`](skills/ulw-research/AGENTS.md) and [`visual-qa`](skills/visual-qa/AGENTS.md) have their own guides. `github` is a TypeScript SDK with vendored parts guarded by `github-skill-vendor-manifest.test.ts`.

## Third-party frontend references (DMCA-safe)

The brand, taste-skill and designpowers references of the `frontend` skill are third-party content. Never commit a copy. Each upstream is a pinned git submodule under `upstreams/`, and the build copies the referenced files into `skills/frontend/references/design/` and `references/designpowers/vendor/`.

- `scripts/frontend-refs-manifest.mjs` is the one map of upstream files. `scripts/materialize-frontend-refs.mjs` copies them verbatim, except that it may JSON-quote an unquoted `description:` in a SKILL.md so the frontmatter parses.
- `packages/omo-codex/plugin/scripts/materialize-shared-upstreams.mjs` initializes the submodules and materializes. The Codex plugin build, `build:shared-skills-assets` and the root `prepack` run it with `--strict`, before `sync-skills.mjs`. Only `script/agent/setup.sh` tolerates a failed submodule init.
- The copies are gitignored by `skills/frontend/.gitignore`, and `skills/frontend/.npmignore` keeps them in the npm package. The project's own design docs are un-ignored by name in that `.gitignore`: add a new one there and to `designOriginals` in the manifest.
- `ATTRIBUTION.md` pins each upstream SHA. Bump with `script/update-frontend-upstreams.mjs` (`--check` compares pins with submodule heads). `provenance-gate.test.ts` fails when a third-party path is committed, a file is missing or a pin drifts.

## Rules

- Bundled scripts must never write next to themselves (#11373): the skills ship inside the signed desktop app, and one new file breaks its signature. Python entries set `sys.dont_write_bytecode` before importing a sibling, documented commands pass `-B` (required for `python3 -m`), and caches go to a user cache directory. `bundled-skill-scripts-write-nothing.test.ts` enforces it.
- Do not pin skill wording with a test; see `.omo/rules/test-discipline.md`, "PROMPT TESTS". Test only what a machine reads: packaging, the depersonalization gate, manifests, the root-path probe and routing membership. A prose-only edit ships without a new test.
- `depersonalization-gate.test.ts` is a security exclusion: no personal paths, tokens or preferences in a shipped skill.
- `packages/omo-opencode/src/shared-skills-package.test.ts` pins this package's `package.json` exactly.
