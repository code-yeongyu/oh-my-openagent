# The desktop app's settings

The OmO desktop app has its own settings pages. Most of them are the app's own and never reach the engine or model routing. **They are changed in the app, never by this SDK.** Name the page and the setting by its on-screen label, and let the user change it there.

When the desktop app launched this engine, an edit of `engine_global` (and its revert) answers `not_editable_here`: the app owns the global engine settings then.

## Settings that reach omo's configuration or the engine

| Page | Setting (on-screen) | What it changes |
|---|---|---|
| Models & providers | Category & agent routing | The same `categories.<name>` and `agents.<name>` keys this SDK reads and edits, in the user's or the project's omo configuration. An edit made there and one made here change the same value. |
| Models & providers | Model routing > Model, Model pad | omo's model profiles. The SDK does not handle these keys (`path_not_allowed`). |
| Runtime | Automatic compaction; Advanced > Compaction tuning (reserve tokens, keep recent tokens, speculative compaction, idle compaction) | The engine's global `compaction.*` settings: see [compaction.md](compaction.md). |
| Runtime | Steering messages, Follow-up messages, OpenAI service tier, terminal settings | Engine settings the SDK does not handle. |
| Project | Default model, Default thinking level, Project settings file | The project's engine settings file. The SDK does not handle these keys. |
| General | Product telemetry | The app keeps the answer and copies it into the user's omo configuration. |
| General (with Developer tools on) | Workspace, Submodules | Where new threads start and how worktrees fill submodules; while unset, the repository's omo configuration decides. |
| General | Permissions | The approval mode new threads start with. The app's own setting; omo's configuration does not override it. |
| Integrations | Browser the agent uses | Which browser the agent drives in a session the app opens. The app's own setting. |
| Tools | MCP servers | omo's MCP server files. The SDK does not handle them. |

## Everything else

Appearance, notifications, sidebar and thread lifecycle (Mark inactive threads as done, Keep threads with a PR, Continue threads after restarts), Source control, Storage, Connections, Network, Keybindings and the rest are the app's alone: they change nothing in omo's configuration or the engine's model choice. Online catalog refresh updates what the app knows about models (capabilities, prices), not which model is picked.

## How to answer

- "Why did my default model change?" The project's Default model on the Project page sets it; this SDK cannot read that key, so point the user there.
- "Change the theme" or "turn off notifications": the app's. Name the page and stop.
- A routing question asked from the app: answer from `status`, and say the same values appear under Models & providers > Category & agent routing.
