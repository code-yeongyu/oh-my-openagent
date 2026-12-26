# computer-use component

Registers desktop computer use on macOS, Linux and Windows when `computer.enabled` resolves true (#8893). The tool definitions, permission parsers, `/computer` command body and skill come from `@oh-my-opencode/senpi-desktop-tool`; this directory wires them to Senpi.

## What is registered

- The search-exposed `computer` tool, with its eval-kernel `kernelPrelude` and a read/exec `permissionParser`.
- `computer_actions`, only when `computer.cua_adapter` is set. It is activated and deactivated together with `computer`.
- With `computer.previous_tool` the two tools, their skill and their engine come back in a build that passes `registerEval` (below). It is the only way back to them: a computer that lacks something for the binding says what, and never gets the tools instead.
- `/computer on|off|status|stop|resume`. Stop and resume are user-only. The command is registered even when computer use is unavailable, and then names the reason.
- The computer-use skill through `resources_discover`. It yields without a collision diagnostic when `disabled_skills` names it or a skill of that name is already loaded (`components/bundled-skills/contributed-skill.ts`, #9160). It describes the `computer` tool. The eval binding brings a skill of the same name for its own helpers (`eval-registration.ts`), and only one of the two is ever offered.

Registration happens at extension load, not at `session_start`, because tool search indexes the catalog when the session starts.

## The eval binding

Passing `registerEval: registerComputerEval` registers no tool. The composer passes it so that `omo.js` does not carry the kernels' source; `bundle-size.test.ts` holds that limit. `eval-registration.ts` wires the binding, `/computer` and the session events; `eval-engine.ts` (in the lazy entry) owns the one `omo-computer-engine` process, started by the first call.

- What the user allows is decided in `eval-engine.ts` before the engine is reached, and handed to the engine as well (`engine-consent.ts`, `consent-file.ts`). `permission-rules.ts` reads the rules for `computer:read` and `computer:exec` before every call. Senpi has no call that answers for one permission, so they come from its settings and its `--permission` flag, which this component registers too because an extension reads only its own flags. It does so when the session starts: at load `--help` would list the flag twice. Input without a rule that allows it is asked for; full access is no such rule.
- An answer covers one run (`run-question.ts`, `run-approvals.ts`), and the question says so. It ends with the run, an interrupt, the session, a changed rule and the user's stop. A no lasts for the run. A stop lasts until the user writes, also into the next run, and an interrupt while a question is open is one. The stop key closes an open question too (`stop-watch.ts`); no message lifts that one, the engine keeps it, and its mark on disk keeps every later engine from opening a session.
- Only `/computer on` takes back the stop of the stop key (`user-requests.ts`): the user's command, with no way to it from a cell. It ends every answer of the run first and approves nothing. The running engine is asked through `stopPath.resume`; without one, a brief engine (`brief-engine.ts`) is started, and only for a stop this session has met. A press that may be newer than the command stands.
- Input to the whole desktop takes the user's screen and has a question of its own, which names the app in front (`foreground-approval.ts`). An app chooses its name itself, so no text of an app reaches a question or a notice except through `foreign-name.ts`, and never a window's title. The notices in `user-stop.ts` carry none. The engine gets the yes as `control.grant`, and each end of it goes with a release.
- A message of the user reaches the engine as `control.userMessage` through Senpi's `input` event (over rpc only from a client that declared `interactive_user`), unless a call is running: Escape may end that call after the user wrote.
- `eval-binding.ts` is the host boundary: scope, `/computer` state and the admission are checked before the engine is reached. A refused or revoked admission also ends the work: the app handles of `getApp`, and the use of the foreground.
- A result counts as delivered once `accept` returned. Whatever can still keep it from the kernel (size, scope, `/computer` state, the admission's release) runs inside `accept`, never after `dispatch`: a call that fails there gives its apps back.
- `computer.diagnose()` and `/computer status` give the same list of problems, each with what the user has to do (`diagnosis.ts`). It asks for nothing and changes nothing: the rules are read as they are, and without a running engine one is started for the question alone, with no session and no listener for the stop key (`engine-diagnosis.ts`), because the listener could make macOS ask for a permission. It is found and started like the engine of a call, so macOS judges the same path, but it is never downloaded for the question. A missing or refused engine is an answer too; any error with a `code` is taken as a refusal. A fault the engine can name goes into `HostFault` or `ConsentFault` in `omo-computer-core`, and the type check then asks for its words here.
- The engine drives only the desktop `OMO_COMPUTER_BACKEND` names. `engine-launch.ts` names the Mac's own on macOS; no other system has a default.
- The user gets the desktop back once per piece of work, through `endWork()`: at the run's end (`agent_end`), and when `desktop-users.ts` sees the last kernel that used the foreground end. A finished cell and Senpi's own turn, which is one step of the model, keep it; an interrupt, a failed or timed out cell, a kernel reset and the session's end do not. The run's end also cancels the call that still runs, in whichever kernel, because the release waits behind it in the engine's queue. When the desktop may not have come back, the user is told once through `ui.notify`.
- The run's end also ends the app handles. An accepted `session_compact` drops the snapshots and refs the model lost; a rejected one reports the same event and changes nothing.
- The kernels' source is generated in `packages/omo-computer-prelude`. So is the reference of the helpers, `skills/computer-use/SKILL.md`, which the binding's `documentation` points to. The build stages it as `extensions/computer-use/SKILL.md`, and it is contributed only with the binding. An error loses all but its message and code on the bridge, so a failed call is answered with a receipt and thrown by the prelude.
- Senpi carries an image only as the whole answer of a binding call. So the receipt of a screenshot names its frame, and the prelude fetches that frame's picture with a second call (`action: "picture"`, a read) and hands it to the kernel's `display`. `eval-engine.ts` sets the size: the `computer.*` caps, and 1280x896 for a model that aims in scaled pixels.
- The engine comes from `computer.engine_path`, else from the installed package: `packages/omo-computer-engine` finds it with its helpers beside it and refuses a missing or wrong-architecture one, or a macOS older than 14, by name. Only the darwin binaries ship it. An npm install downloads it on first use (`engine-download.ts`): `bin/computer-engine.json` in `omo-ai` names the release and the checksums, and the previous engine's downloader and cache are used. On a Mac a signed release then starts from one fixed place, `<omo home>/engines/omo-computer-engine/<host>/` (`engine-launch.ts`), because macOS ties the user's grants to the path. An older engine may still run there, so the helpers' names carry their checksum and each engine is told its own two. The `computer` tool reads the same key for the desktop engine; the binding refuses that one by its handshake (`COMPUTER_ENGINE_INCOMPATIBLE`).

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

- `scripts/qa/computer-eval-e2e.mjs`: the eval binding in the real Senpi with both kernels, a real compaction and an abort, over the real engine on its fake desktop.
- `scripts/qa/computer-use-e2e.mjs`: the real Senpi and engine on the fake backend.
- `scripts/qa/computer-control-rpc-e2e.mjs`: the foreground-control confirm over RPC.
- `scripts/qa/computer-control-live-macos.mjs`: the same grant against the real macOS backend.
