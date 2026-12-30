# Hashline edit tool

Registered as `edit` when `hashline_edit` is true. Every line reference carries a content hash (`42#VK`), and an edit is rejected if the line has changed since it was read. The matching `LINE#ID|content` read output comes from `src/hooks/hashline-read-enhancer/`.

## Where the code lives

The algorithm is in `packages/hashline-core`: hashing, validation, ordering, deduplication, applying, autocorrection and diffs. Most files here only re-export it, so change the behavior there. This directory owns:

- `tools.ts`: the tool schema.
- `tool-description.ts`: the instructions the model sees. Update them whenever the edit semantics change.
- `hashline-edit-executor.ts`: file reads and writes, delete, rename and result metadata.
- `formatter-trigger.ts`: runs the formatters configured in OpenCode after a write.

## Edit semantics

- `replace` needs `pos` or `end` and replaces one line or the inclusive range. `append` and `prepend` insert at an anchor, or at the end or start of the file without one.
- `lines` is required for every op. With `replace`, `null` or `[]` deletes the lines.
- All edits in one call refer to the original file. They are validated together and applied from the bottom up. Two replaces of the same line, and an insert inside a replaced range, are rejected.
- `delete: true` needs an empty `edits` array and cannot be combined with `rename`.
- A missing file is created only when every edit is an unanchored `append` or `prepend`.
- An edit that changes nothing returns an error, unless it is a rename.
- On a hash mismatch nothing is written. The error lists the current `LINE#ID` tags so the model can retry.
- BOM and line endings are normalized before hashing and restored on write.

## Formatter behavior

Formatters run after the write, so the file on disk can differ from the requested text and earlier line tags can become stale. Formatter failures are logged and do not fail the edit. The formatter list is cached per directory for the life of the process; tests reset it with `clearFormatterCache`.
