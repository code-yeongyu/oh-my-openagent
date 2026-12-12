# assets/ - Generated Schemas

## OVERVIEW

Checked-in JSON artifacts consumed by editors, CLIs, installers, and published packages. This directory is output, not the source of configuration or help contracts.

`oh-my-opencode.schema.json` and `omo.schema.json` are written only by the release (#13256): the release stamp runs `bun script/build-schema.ts assets` and commits them in the release-state PR, so the documented raw URL describes the last release, not the tip of `dev`. The changelog gate refuses either file in any other PR.

## STRUCTURE

```
assets/
├── oh-my-opencode.schema.json   # OpenCode edition config schema
├── omo.schema.json              # Harness-neutral omo.json schema
└── help/                        # Machine-readable CLI help schemas
    ├── acp.schema.json
    ├── doctor.schema.json
    ├── sandbox.schema.json
    └── status.schema.json
```

## SOURCE OF TRUTH

| Artifact | Generator / source |
|----------|--------------------|
| `oh-my-opencode.schema.json` | `script/build-schema.ts` + OpenCode Zod schemas under `packages/omo-opencode/src/config/schema/` |
| `omo.schema.json` | `script/build-omo-schema.ts` + `packages/omo-config-core/` |
| `help/*.schema.json` | `script/build-help-schemas.ts` + CLI help definitions |

## COMMANDS

```bash
bun run build:schema                 # writes dist/omo.schema.json + dist/oh-my-opencode.schema.json, never assets/
bun run build:omo-schema             # writes dist/omo.schema.json
bun run script/build-help-schemas.ts
bun test tests/omo-schema-freshness.test.ts
```

## CONVENTIONS

- Help schemas: regenerate after changing a help definition and commit the output with that change.
- Config schemas: never commit them in a PR. Change the Zod source only; the next release regenerates both files.
- Review diffs for accidental field removal, default changes, or stale descriptions.

## ANTI-PATTERNS

- Never hand-edit generated JSON.
- Never fix a freshness test by weakening or deleting the assertion.
- Never update only one schema copy when a shared source feeds multiple artifacts.
