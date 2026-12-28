# visual-qa - Bundled Visual-Evidence CLI

A zero-dependency Node CLI that produces machine evidence (`image-diff`, `tui-check`), and the TypeScript sources it is bundled from. The two must stay in step.

## STRUCTURE

```
visual-qa/
├── SKILL.md                      # reviewer workflow and evidence gates
├── references/browser-setup.md   # capture engines and the viewport/theme matrix
├── references/behaviour-evidence.md  # state and flow cases behind checklist H12-H19
└── scripts/
    ├── visual-qa.mjs             # SHIPPED RUNTIME: bun-build bundle of cli.ts (+ embedded modules)
    ├── cli.ts                    # development source; dispatches image-diff / tui-check
    ├── image-diff.ts             # diffImages: 8x8 grid cells, hotspots, rounded metrics
    ├── tui-grid.ts               # checkTui: column overflow + border alignment verdicts
    ├── east-asian-width.ts       # charWidth / stringWidth: CJK-aware width math
    ├── ansi.ts                   # ANSI escape stripping (width must be escape-aware)
    ├── png-decode.ts / png-crc.ts / png-synth.ts   # stdlib PNG codec (no deps)
    ├── types.ts
    └── *.test.ts                 # co-located bun tests
```

## BUNDLE/SOURCE DUALITY

`visual-qa.mjs` is the artifact the skill's commands invoke (`node "$SKILL_DIR/scripts/visual-qa.mjs" ...`); the `.ts` files exist for development and tests only. Land a behavior fix in the TS source and regenerate the bundle from `cli.ts` in the same change. Most tests import the sources and only one in `cli.test.ts` runs the bundle, so a missed rebuild can ship the old behavior unnoticed. Never hand-edit the `.mjs`.

## SURFACE

`image-diff <reference.png> <actual.png>` and `tui-check <capture.txt> --cols <N>` print a JSON verdict (hotspot cells, overflow lines, wide-char columns, border alignment).

## CONVENTIONS

- Zero runtime dependencies: PNG and ANSI handling are written in `scripts/`, and the bundle imports only `node:` builtins. Keep it that way.
- Width is never `String.length`: CJK wide characters and ANSI escapes are accounted for before any column math.
- Tests are co-located `bun test scripts/*.test.ts`, given/when/then style per repo convention.

## ANTI-PATTERNS

- Column math that ignores CJK width or ANSI escapes is wrong by construction; `tui-check` exists because text-diff tools get terminal grids wrong.
- Skill-level rule worth repeating for code changes: `tmux capture-pane` is forbidden as a capture mechanism.

## COMMANDS

```bash
# from packages/shared-skills/skills/visual-qa/
node scripts/visual-qa.mjs image-diff <reference.png> <actual.png>
node scripts/visual-qa.mjs tui-check <capture.txt> --cols 80
bun test scripts/*.test.ts
```

- Parent (source checkout only; not shipped with the skill): `packages/shared-skills/AGENTS.md`.
