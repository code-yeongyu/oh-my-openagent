# hashline-core - Hash-Anchored Edit Primitives (Core)

The engine behind the Hashline edit tool. It tags each line as `LINE#HASH|content`, rejects an edit whose hash no longer matches the file, then applies `replace`, `append` and `prepend` edits with autocorrection, deduplication and a unified diff. Only the OpenCode edition uses it, through the re-exports in `packages/omo-opencode/src/tools/hashline-edit/`.

| Area | Files in `src/` |
|------|-----------------|
| Hashing and `LINE#HASH` formatting | `hash-computation.ts`, `xxhash32.ts`, `constants.ts`, `hashline-chunk-formatter.ts` |
| Reference validation | `validation.ts` (`HashlineMismatchError`) |
| Applying edits | `edit-operations.ts` (`applyHashlineEditsWithReport`), `edit-operation-primitives.ts` |
| Normalizing, deduplicating, ordering | `normalize-edits.ts`, `edit-deduplication.ts`, `edit-ordering.ts` |
| Autocorrecting replacement text | `autocorrect-replacement-lines.ts`, `edit-text-normalization.ts` |
| Diffs, BOM and line endings | `diff-utils.ts`, `hashline-edit-diff.ts`, `file-text-canonicalization.ts` |

## Rules

- Hashes must be identical under Bun and Node: `xxhash32.ts` uses `Bun.hash.xxHash32` when present and a pure JS implementation otherwise. Do not add an npm hash dependency.
- Lines with a letter or digit hash with seed `0`. Lines without one (blank or punctuation only) use the line number as the seed, so identical separators at different positions get different hashes.
- Validation accepts both `computeLineHash` (trailing whitespace trimmed) and `computeLegacyLineHash` (all whitespace removed), so older references still validate.
- `normalizeHashlineEdits` accepts only the `op`/`pos`/`end`/`lines` form and rejects any other op.
- `diff` is the only npm dependency, used by `generateUnifiedDiff`.

Test with `bun test packages/hashline-core/src/`.
