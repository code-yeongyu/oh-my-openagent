# computer-use component

Registers desktop computer use on macOS, Linux and Windows when `computer.enabled` resolves true (#8893). The tool definitions, permission parsers, `/computer` command body and skill come from `@oh-my-opencode/senpi-desktop-tool`; this directory wires them to Senpi.

## What is registered

- The search-exposed `computer` tool, with its eval-kernel `kernelPrelude` and a read/exec `permissionParser`.
- `computer_actions`, only when `computer.cua_adapter` is set. It is activated and deactivated together with `computer`.
- `/computer on|off|status|stop|resume`. Stop and resume are user-only. The command is registered even when computer use is unavailable, and then names the reason.
- The computer-use skill through `resources_discover`. It yields without a collision diagnostic when `disabled_skills` names it or a skill of that name is already loaded (`components/bundled-skills/contributed-skill.ts`, #9160).

Registration happens at extension load, not at `session_start`, because tool search indexes the catalog when the session starts.

## Lazy loading

- `index.ts` is the registration shell and all that `omo.js` carries. The desktop service, engine child, handle and `execute` live in `runtime.ts`, shipped as `extensions/omo-computer-use.js` and imported on the first `/computer`, tool activation or tool call (#9113). A failed import is not cached.
- `src/computer-use-lazy-runtime.test.ts` fails when implementation code reaches the entry bundle.
- The prelude texts are in no bundle. The build stages `extensions/assets.generated.json` from `packages/senpi-desktop-prelude/src/assets.generated.json`, and the definitions read it once per process.
- Nothing starts until the tool is activated. Activation opens the engine session and arms the stop chord.

## Settings and host requirements

- Settings come from the snake_case `computer` block of `omo.json` and are mapped in `settings.ts`. An invalid block registers no tool and logs a warning.
- A host without `getActiveTools`, `setActiveTools` or `executeTool` registers no tool.
- A Senpi that does not read `permissionParser` and `kernelPrelude` still runs the tool, but without permission tiers or the eval global.
- A foreground-control grant ends with the task: `agent_end` and session close must revoke it.

## QA

- `scripts/qa/computer-use-e2e.mjs`: the real Senpi and engine on the fake backend.
- `scripts/qa/computer-control-rpc-e2e.mjs`: the foreground-control confirm over RPC.
- `scripts/qa/computer-control-live-macos.mjs`: the same grant against the real macOS backend.
