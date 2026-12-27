# `look_at` tool

Sends images, PDFs and diagrams to a `multimodal-looker` child session and returns its text summary. It is meant for quick extraction, not for visual precision or exact reading. The agent itself is defined in `src/agents/multimodal-looker.ts`.

## Flow

1. `look-at-arguments.ts` normalizes the singular and plural arguments (`file_path`, `file_paths`, `image_data`, `image_data_list`; `path` is an alias). At least one input and a `goal` are required. Remote URLs are rejected.
2. `look-at-input-preparer.ts` builds the message parts. JSON files are inlined as text. Formats the providers do not accept, such as HEIC, camera RAW and PSD, are converted to JPEG.
3. `look-at-session-runner.ts` creates the child session and sends the prompt.
4. `session-poller.ts` waits for the result, polling every 1 s for up to 120 s.

## Rules

- The child runs with `task`, `call_omo_agent` and `look_at` disabled to prevent recursion.
- `read` is disabled too (`READ_ENABLED` in `look-at-prompt.ts`). The file is already attached, and the prompt tells the agent not to load it by path. Change the flag and the prompt together.
- Conversion writes temporary files. `tools.ts` removes them in `finally` through `cleanup()`, and every early error return in the preparer must remove them too.
- Conversion tries `sips` first on macOS and then ImageMagick. File paths are passed after `--` so a file name cannot be read as an option.
- A prompt error can be ambiguous, so the runner checks the child session for output before it reports a failure.

## Model choice (`multimodal-agent-metadata.ts`)

A model registered for the agent is always used, even if it is not in the vision-capable cache. Otherwise the tool tries the cached vision-capable models and then the `multimodal-looker` chain in `packages/model-core/src/agent-model-requirements.ts`. It accepts the result only if that model is in the vision-capable cache.
