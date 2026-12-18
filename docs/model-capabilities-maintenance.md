# Model Capabilities Maintenance

This project treats model capability resolution as a layered system:

1. runtime metadata from connected providers
2. `models.dev` bundled/runtime snapshot data
3. explicit compatibility aliases
4. heuristic fallback as the last resort

## Internal policy

- Built-in OmO agent/category requirement models must use canonical model IDs.
- Aliases exist only to preserve compatibility with historical OmO names or provider-specific decorations.
- New decorated names like `-high`, `-low`, or `-thinking` should not be added to built-in requirements when a canonical model ID plus structured settings can express the same thing.
- If a provider or config input still uses an alias, normalize it at the edge and continue internally with the canonical ID.

## When adding an alias

- Add the alias rule to `packages/model-core/src/model-capability-aliases.ts`.
- Include a rationale for why the alias exists.
- Add or update tests so the alias is covered explicitly.
- Ensure the alias canonical target exists in the bundled `models.dev` snapshot.

## Hand-scoped snapshot entries

`packages/omo-opencode/src/generated/model-capabilities.generated.json` has two writers:

- the daily `refresh-model-capabilities` workflow (`bun run build:model-capabilities`, fetched from `models.dev`), and
- feature PRs that add one scoped entry for a model the upstream catalog does not carry yet (for example #10187 added `gemini-4-argon`).

The refresh **merges** into the committed file (#10665, `mergeModelCapabilitiesSnapshots` in `packages/model-core/src/model-capabilities-snapshot-merge.ts`): entries `models.dev` carries are added or updated, and committed entries it does not carry are kept. A run that changes no entry writes nothing. The workflow opens or updates one refresh PR whose body lists the added, changed and kept ids, and enables auto-merge, so the PR lands once its CI is green.

- When you add an entry by hand, keep it to the entry itself: do not regenerate the whole file from `models.dev` in a feature PR, and leave `generatedAt` alone. Write it in the shape the refresh writes (two-space `JSON.stringify` formatting, the map key equal to `id` lowercased, only the fields below).

### A data snapshot, not a build output

The file is classified as a **data snapshot** (#16749): its source is `models.dev` at refresh time merged with hand-scoped entries, so nothing in the repository can regenerate it and compare, unlike the committed bundles whose freshness checks rebuild them from their sources. Its freshness check is a shape contract instead, `packages/model-core/src/model-capabilities-snapshot-schema.test.ts`, which runs in the Linux test legs and in `bun run test:model-capabilities` (so the refresh workflow runs it before it opens a PR). It fails on any content the producer could not have written:

- text that is not `JSON.stringify(snapshot, null, 2)` plus a newline;
- top-level fields other than `generatedAt` (an ISO timestamp), `sourceUrl` (`https://models.dev/api.json`) and `models`;
- an entry whose key is not its `id` lowercased, or with a field other than `id`, `family`, `reasoning`, `temperature`, `toolCall`, `modalities` (`input` / `output`: non-empty string lists) and `limit` (`context` / `input` / `output`: whole numbers), or with a value of the wrong type.

The CI scope rules treat a change to it as data: it does not mirror a source in the diff, and the shape test, not a platform leg, is what checks it.
- Retiring a hand-scoped entry is a deliberate PR that deletes it; the refresh never removes one.

## Guardrails

`collectModelCapabilityGuardrailIssues()` in `packages/model-core/src/model-capability-guardrails.ts` reports these issue kinds:

- exact alias targets missing from the bundled snapshot
- exact alias keys that became canonical `models.dev` IDs
- pattern aliases that rewrite canonical snapshot IDs
- built-in requirement models that rely on an alias or are missing from the snapshot

`bun run test:model-capabilities` checks that the detector finds each kind on synthetic snapshots. Against the bundled snapshot it asserts only that a short list of built-in models is not missing from it (`model-capability-guardrails.test.ts`); it does not fail on every issue the detector reports for the real file. The scheduled `refresh-model-capabilities` workflow runs that suite before it opens a refresh PR, so the same limit applies there.
