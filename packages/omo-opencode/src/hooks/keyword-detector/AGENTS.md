# Keyword detector

Detects mode keywords in user messages on `chat.message` and appends the matching mode prompt to the message text. The Transform composer creates it, but it has no `messages.transform` handler.

## Keywords

| Type | Trigger | Effect |
|------|---------|--------|
| `ultrawork` | `ultrawork`, `ulw` | Ultrawork prompt chosen by agent and model |
| `team` | `team mode`, `team-mode`, `team_mode`, `teammode` | Team mode prompt |
| `hyperplan` | `hyperplan`, `hpp` | Loads the `hyperplan` skill |
| `hyperplan-ultrawork` | the two keywords adjacent, in either order | Combined banner plus the ultrawork prompt; replaces the two separate ones |

Two patterns have deliberate exclusions. `ulw-*` skill names do not trigger ultrawork, and a leading dot keeps `.hpp` file names from triggering hyperplan (#4215). Text inside code blocks and inline code is ignored.

## Where the text lives

Prompt bodies are Markdown in `packages/prompts-core/prompts/ultrawork/` and `packages/prompts-core/prompts/mode/`, imported through `@oh-my-opencode/prompts-core`. The files under `ultrawork/`, `team/` and `hyperplan/` here hold only triggers and thin loaders. Edit the wording in prompts-core.

`ultrawork/source-detector.ts` picks the variant in this order: planner agent, GPT, Gemini, GLM, default. `ultrawork/ultrawork-source-routing.test.ts` pins the routing.

## Who receives an injection

- Never: synthetic or internal messages, system directives, slash commands, OpenCode's own `builder` and `plan` agents, and background subagent sessions.
- Planner agents receive only `team`. The ultrawork and hyperplan types are filtered out.
- Sessions other than the main one receive only `ultrawork` and `hyperplan-ultrawork`.
- The agent comes from `getSessionAgent()` first; the event's `agent` field can be stale.

## Session state

- An explicit ultrawork keyword keeps the mode active for the session. Later messages get a short marker, or the full prompt again when the model variant changes.
- After `session.compacted`, `src/plugin/system-transform.ts` calls `getSystemTransformGuidance` to restore the full prompt until the next message.
- `/stop-continuation` clears the mode, and `session.deleted` clears all state.

## Config

`keyword_detector.disabled_keywords` turns types off, and `keyword_detector.enabled_expansions` is an allowlist. Disabling `ultrawork` or `hyperplan` also disables the combined type. The schema is `OmoKeywordDetectorSettingsSchema` in `packages/omo-config-core`, shared with OmO Native.
