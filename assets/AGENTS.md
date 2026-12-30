# assets/ - Generated JSON Schemas

Everything here is generator output that editors, CLIs and published packages read. Change the source and regenerate; never hand-edit the JSON.

| Artifact | Source | Who writes it |
|----------|--------|---------------|
| `oh-my-opencode.schema.json` | `script/build-schema.ts` over the Zod schemas in `packages/omo-opencode/src/config/schema/` | Only the release |
| `omo.schema.json` | `script/build-omo-schema-document.ts` over `packages/omo-config-core/` | Only the release |
| `help/*.schema.json` | `script/build-help-schemas.ts` over `packages/omo-opencode/src/help/schema/` | The PR that changes the source |

## Rules

- Never commit `oh-my-opencode.schema.json` or `omo.schema.json` in a normal PR (#13256). The release stamp runs `bun script/build-schema.ts assets` and commits both in the release-state PR, and the changelog gate refuses them anywhere else. The documented raw URL therefore describes the last release, not the tip of `dev`.
- For a config change, edit the Zod source only.
- For a help schema change, regenerate and commit the output in the same PR. Review the diff for dropped fields and changed defaults.
- Never fix a schema test by weakening or deleting its assertion.

## Commands

```bash
bun run build:schema                      # both config schemas, into dist/ (never assets/)
bun run build:omo-schema                  # dist/omo.schema.json only
bun run script/build-help-schemas.ts      # rewrites assets/help/
bun test tests/omo-schema-freshness.test.ts   # example configs validate against the generated omo schema
```
