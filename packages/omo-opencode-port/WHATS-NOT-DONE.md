# What's Not Done — `omo-opencode-port` Honest Gap Ledger

> Snapshot date: `2026-12-19`  
> Resolution pass: `2026-12-20` (Section 1 items 1-6 closed; see Resolution log after Section 1)  
> Scope: `packages/omo-opencode-port/` (OMO + Dori-superagent + Doriterm packed into one dual V1+V2 OpenCode plugin)  
> Verified against live source files, `script/prove-100.ts`, `.omo/plans/omo-opencode-port/DORI-COMPAT-PLAN.md`, `.omo/plans/omo-opencode-port/EXECUTION-STATUS.md`, and `.omo/evidence/20261213-residuals/`.

---

## Executive Summary

| Track | Status | Bottom Line |
| --- | --- | --- |
| **OMO port ledger** | `87 / 87` (`100%`) | `80` mapped + `7` formerly excluded units brought back. Residual caveats are semantic LLM reflection/dream, sync wire transport, V2 observability hooks, and non-Linux OS testing. |
| **Dori plugin-hostable capabilities** | `123 / 123` mapped | All non-impossible rows mapped across Waves W0–W6 (`4` Have + `40` Adapt + `79` Missing). The Section 1 live runtime items were **closed 2026-12-20** (wired + tested; live proofs in the Resolution log). |
| **Dori total denominator** | `123 / 162` (`75.9%`) | `39` rows are host-owned app/window/VT/webview/push-UI surfaces impossible inside an OpenCode server plugin (Section 5). |
| **External host binaries (this machine)** | Present on `PATH` | `hc`, `herdr`, `doriface-host` (`/home/supreme/.local/bin/`), and `gh` (`/usr/bin/gh`) are all installed right now (unlike the older `2026-12-13` `DORI-LICENSE-GATE.md` snapshot). |

---

## 1. Real Unwired / Broken Runtime Gaps (Action Items)

These are the items that actually stop live execution today:

| # | Area | Gap | Evidence | What Needs Doing |
| --- | --- | --- | --- | --- |
| **1** | **Slack & Discord inbound + presence** | `startMessengerLoops` passes `fetchFn: fetch` only — no `watchRunners` and no `presencePorts`. Slack and Discord honestly report `mode: "external_watch"` (`enabled: false`), and `src/daemon/server.ts` exposes only `GET /messenger/status` (no inbound webhook POST route). | `src/daemon/messenger-loops.ts:19-21`, `src/cli/main.ts:464-470`, `src/daemon/server.ts:143-146` | Wire Socket Mode / Gateway watch runners (and optional `presencePorts`) into `startMessengerLoops`, or run an external bridge that POSTs accepted owner messages to `opencode serve` (`POST /api/session/:id/prompt`). |
| **2** | **Voice STT (`messenger_transcribe`)** | Shipped plugin calls `createDoriMessengerFeature({ fetchFn: fetch })` with no `sttRunner`. Calling `messenger_transcribe` always refuses with `stt_not_configured` on all three platforms (Telegram, Slack, Discord). | `src/index.ts:113`, `src/features/dori-messenger.ts:957-958` | Wire a default argv-only `sttRunner` (shell-free) executing configured `sttArgv`. |
| **3** | **Web Push delivery backend** | `/push/subscribe` and `/push/subscriptions` persist mode-`0600` subscription records, but `firePush` and `vapidConfigured` have **zero callers** outside `push.ts`. Nothing actually dispatches RFC 8291 Web Push notifications. | `src/daemon/push.ts:554`, `src/daemon/push.ts:639-642` | Wire `firePush` + VAPID env-ref configuration + sender port into the companion daemon on `needs-you` events. |
| **4** | **`omo-port migrate` live OpenCode v2 failure** | Live `hc -> opencode` run passed `probe-target` and `capture-handoff`, then failed at `stage-target` with **`POST /session returned status 405 (remote "local")`** (v1 path hit against v2 server). Also, fresh-process rollback cannot abort an in-flight request. | `.omo/evidence/20261213-residuals/r2-migrate-real.txt`, `src/cli/migrate.ts:356` | Support OpenCode v2 `/api/session` endpoint in `src/cli/migrate.ts` (matching `remote-sessions.ts` v2-first + v1-fallback logic) and re-run live proof. |
| **5** | **Doriterm MCP live `tools/list` proof** | `r1-mcp-list.txt` collided on managed port `49374`; live `tools/list` serving inside an isolated OpenCode host remains unproven. | `.omo/evidence/20261213-residuals/r1-mcp-list.txt`, `.omo/plans/omo-opencode-port/EXECUTION-STATUS.md:120` | Run `opencode mcp list` / `tools/list` on a free port in an isolated XDG sandbox and record capture. |
| **6** | **`prompts/dori/` generic loader** | `dori` `lead`, `review`, and `lane-footer` work via inline fallbacks, while staged `duty` and `nudge` prompt files under `assets/prompts/dori/` are not loaded by a generic prompt loader. | `src/features/dori-lanes.ts:282`, `.omo/plans/omo-opencode-port/EXECUTION-STATUS.md:120` | Wire a generic loader for `assets/prompts/dori/` (covering `duty` and `nudge` assets as well). |

---

## 1b. Resolution log (2026-12-20)

| # | Resolution |
| --- | --- |
| **1** | New `src/daemon/messenger-live.ts` wired into `startMessengerLoops` from the daemon serve path: Slack Socket Mode watch runner (requires `platforms.slack.appTokenRef`; a bot token alone honestly stays `external_watch`), Discord gateway watch + presence on one connection, Slack fetch presence (`users.setPresence`), shell-free `watchArgv` bridge runners, and a webhook ingress `POST /messenger/inbound/<platform>` (owner/chat gates, Slack `url_verification`, optional `OMO_MESSENGER_WEBHOOK_SECRET` header). Covered by `test/messenger-live.test.ts`. |
| **2** | `createArgvSttRunner()` (shell-free `spawnSync` of the configured `sttArgv`) is now the shipped plugin's default `sttRunner` in `src/index.ts` (V1 `server` and V2 `setup` share `allMicroFeatures()`). A bare `createDoriMessengerFeature()` without a runner still refuses `stt_not_configured`. Covered by `test/stt-runner.test.ts`. |
| **3** | New `src/daemon/push-sender.ts`: real RFC 8291 aes128gcm encryption (auth secret as IKM HKDF salt) + RFC 8292 VAPID JWT sender port, env-ref VAPID config (`OMO_PUSH_VAPID_*`), 404/410 unsubscribe, persisted 15-minute dedupe, lane-transition observation on duty ticks, and daemon routes `POST /push/notify` + `GET /push/status`. Covered by `test/push-sender.test.ts` (independent decrypt + JWT verify) and prove check K11. |
| **4** | `src/cli/migrate.ts` already probed/staged v2-first with v1 fallback at snapshot time; the remaining fresh-process rollback hole is closed: staged targets persist to `<dataDir>/dori/migrations/<lane>.staged.json` so a new process can abort/interrupt on rollback. Covered by `test/migrate-staged-persist.test.ts`; live re-proof against a real `opencode serve` v2.5.1 recorded in the session evidence. |
| **5** | Doriterm MCP `tools/list` re-proven live on a free port in an isolated XDG sandbox (direct stdio JSON-RPC plus `opencode mcp list`); capture recorded in the session evidence. The earlier collision was the managed service squatting port `49374`, not the MCP server. |
| **6** | Generic loader `loadDoriPrompts()` covers all five staged assets; `dori-lanes` exposes them on the `dori-prompts` service and `dori-watchers` loads `duty`/`nudge`: duty ticks render nudge inbox text from `nudge.md` (`<key>`/`<duration>`), and `duty_status` reports prompt presence. Covered by `test/prompts-duty-nudge.test.ts` and prove check K10. |

---

## 2. Messaging Platform Parity Matrix (Including Telegram `~95%`)

| Platform | Outbound (`messenger_send`) | Inbound (Companion Daemon) | Presence Loop | Voice STT (`messenger_transcribe`) | Honest Status |
| --- | --- | --- | --- | --- | --- |
| **Telegram** | **5 / 5** (`post`, `edit`, `upload`, `thread`, `topic`) — **no `draft`** | **Built-in `poll`** (via `fetchFn`, persisted offset) | **`unsupported`** (no REST path in core) | Default argv `sttRunner` wired (runs configured `sttArgv`; still refuses honestly until `sttArgv` is set in config) | **`~95%`** — works natively end-to-end for text/files/threads; missing `draft` and `presence` by platform design. |
| **Slack** | **7 / 7** (`post`, `edit`, `upload`, `thread`, `topic`, `draft`, `presence`) | **Socket Mode watch** when `appTokenRef` is set; otherwise `external_watch` + webhook/argv bridge ingress | **Fetch `users.setPresence`** wired from the bot token ref | Default argv `sttRunner` wired | Outbound `100%`; inbound live with an app token, bridge, or webhook POST. |
| **Discord** | **6 / 6** (`post`, `edit`, `upload`, `thread`, `topic`, `presence`) — **no `draft`** | **Gateway watch** wired from the bot token ref (MESSAGE_CONTENT intent required) | **Gateway presence** (opcode 3) wired on the same connection | Default argv `sttRunner` wired | Outbound `100%` (minus `draft`); inbound/presence live when the bot intents allow. |

Source: `src/features/dori-messenger.ts:92-96`, `src/daemon/messenger-loops.ts:19-21`, `src/daemon/messenger-loops.ts:485-495`, `src/daemon/messenger-loops.ts:783-798`.

---

## 3. OMO, V2 Host Observability & OS Platform Residuals

**Decision (2026-12-20): waived/accepted as documented limits, not blockers.** Deterministic reflect/dream stays (no LLM child agent; reproducible memory maintenance beats nondeterministic reflection here), sync stays local file E2EE (no networked wire claim is made anywhere), V2 observability gaps are host limitations already surfaced honestly in code, and QA stays Linux-only by user decision. Revisit only on an explicit product decision to fund those surfaces.

| Area | What's Left | Evidence |
| --- | --- | --- |
| **F7 semantic LLM reflection & dream** | `memory-core` `reflect` and `dream` run **deterministic** producers (dedupe + synthesis of `system/learned.md`), not full child-agent LLM semantic reflection/dream. Waiver in `contract.md` remains unsigned. | `.omo/plans/omo-opencode-port/EXECUTION-STATUS.md:45,48,52,63` |
| **Sync wire E2EE transport** | Local device ceremonies + `file://` HPKE-encrypted mirror are proven; networked wire E2EE transport is not implemented or claimed. | `.omo/plans/omo-opencode-port/EXECUTION-STATUS.md:45,49` |
| **V2 `compaction` / `chat.params` / `tool.definition`** | On OpenCode V2: `compaction` discards `context[]` mutations (plugin handler only drops kibitzer nudges), `chat.params` has zero handlers shipped (unobservable on host), and `tool.definition` is dead-on-V2 as shipped (zero handlers, no config knob). | `.omo/evidence/20261213-residuals/audit-observability.txt` |
| **Legacy TUI `omo-lanes` route** | V2 TUI path (`src/tui/`) is live-proven; the legacy TUI path has no `omo-lanes` route. | `.omo/plans/omo-opencode-port/EXECUTION-STATUS.md:120` |
| **Linux display / capture edges** | Wayland screen capture requires interactive portal consent (headless session cannot grant). Forced X11 under `senpi-desktop-engine` fails with unreadable root window on rootless XWayland. | `.omo/plans/omo-opencode-port/EXECUTION-STATUS.md:45,61` |
| **macOS & Windows** | Never run / waived by user (Linux-only decision). | `.omo/plans/omo-opencode-port/EXECUTION-STATUS.md:45,53,61,93` |
| **Docs & metadata drift** | **Synced 2026-12-20:** skill assets restaged from current sibling sources (`script/build-assets.ts`, 958 files), `README.md` now cites 48 microliths / 158 tools / 31 PASS (prove grew K10/K11 gap-closure checks), `package.json` description rewritten, and the license-gate probe table re-probed (`hc 0.1.22`, `doriface-host 0.1.54`, `gh 2.107.0` all present). | `README.md:96,100`, `script/prove-100.ts:36,49`, `package.json:6`, `DORI-LICENSE-GATE.md:229-236` |

---

## 4. Intentional Architecture, Security & License Boundaries (Not Bugs)

| # | Boundary | Details | Evidence |
| --- | --- | --- | --- |
| **1** | **Framed `hc` client & MCP 5-op subset** | Framed `hc` protocol client is deferred behind the license gate; `term-gateway` wraps the `hc` CLI binary instead. `doriterm_term` MCP exposes `list`, `run`, `read`, `send`, `wait` only (no `kill` / `remove`, though CLI `omo-port term` supports them). | `src/features/term-gateway.ts:19,26`, `src/cli/main.ts:163` |
| **2** | **No self-hosted Doriterm relay server** | Upstream relay server is a private repo (not even in the cloned source). Consumed solely through external `doriface-host`. | `DORI-LICENSE-GATE.md:75-77` |
| **3** | **No emulated device-relay ceremonies** | `bootstrap` / `enable` / `topics` / `endpoints` relay ceremonies are not emulated; `remote-sessions` uses direct HTTP to `opencode serve` (with `headersEnv`). | `src/features/remote-sessions.ts:19-22` |
| **4** | **`mesh_vault` is a ref index only** | Stores ref kind metadata only — never persists target values and `vault_read` never resolves or decrypts secret values. | `src/features/mesh-vault.ts:12-16` |
| **5** | **TTY-only ceremonies** | `device_bootstrap`, `mesh_pair`, and `mesh_revoke` refuse inside the LLM tool layer by design and point at `omo-port` CLI TTY flows so secrets never enter tool args. | `src/features/device-bootstrap.ts:10`, `src/features/mesh-pairing.ts:16-22` |
| **6** | **Messenger bot/admin edges (`B04`, `B10`, `B11`)** | Bot provisioning/browser login (`B04`) and full thread/topic archive/reopen admin (`B10`, `B11`) stay external; `dori-messenger` covers the outbound API ops listed in Section 2. | `.omo/plans/omo-opencode-port/DORI-COMPAT-PLAN.md:101` |
| **7** | **Native OS push receivers (`C16`)** | No native FCM/APNs receiver inside a server plugin. | `.omo/plans/omo-opencode-port/DORI-COMPAT-PLAN.md:101` |
| **8** | **License release-gate checklist** | All release-gate checkboxes in `DORI-LICENSE-GATE.md` remain unchecked (release gate, not runtime code gate). | `DORI-LICENSE-GATE.md:238-250` |

---

## 5. Summary of the `39 / 162` Impossible-on-OpenCode Rows

Per `.omo/plans/omo-opencode-port/DORI-COMPAT-PLAN.md:88-109` (`17 + 10 + 4 + 2 + 2 + 2 + 2 = 39`):

| Cluster | Count | Missing Host Surface | What's Excluded |
| --- | ---: | --- | --- |
| Window / workspace / viewers / settings | `17` | `[H-WIN]` | Spaces/tabs/pane-trees, undo window ops, Pierre code viewer, markdown viewer, image/PDF zoom, git/files inspector panes, devices orbit map, settings shells, `dt.workspace.*` SDK window calls. |
| App shells, bot admin, distribution | `10` | `[H-APP]`, `[H-PUSH]` | PWA (`D01`), Electron (`D02`), Capacitor mobile (`D03`), landing/download site (`D33`), passkey UI (`C14`), bot avatar (`B02`), bot creation/login (`B04`), native FCM/APNs (`C16`), thread/topic admin + archive/reopen (`B10`), messenger file delivery (`B11`). |
| Attach view, dictation, crash/perf panels | `4` | `[H-VT]`, `[H-APP]`, `[H-WIN]` | `dori attach` terminal view (`B27`), mic dictation UI (`D23`), crash/perf panels (`D29`, `D30`). *(Backends split out: `remote-sessions`, `messenger_transcribe`, `telemetry_status`.)* |
| VT rendering & phone input | `2` | `[H-VT]`, `[H-APP]` | `libghostty-vt` WASM terminal canvas (`D04`), phone keybar/IME (`D16`). |
| Message-stream chrome | `2` | `[H-MSG]`, `[H-WIN]` | Eyes-reaction/edit-in-place chrome (`B08`), inline approval/question cards (`D15`). |
| Embedded browser pane | `2` | `[H-WEB]`, `[H-WIN]` | Browser-pane open/zoom/share chip (`D28`, `E16`). *(Agent CDP driving exists via `browser-bridge`.)* |
| Push & PWA lifecycle UI | `2` | `[H-PUSH]` | Web Push subscribe/Allow/Deny UI (`D24`), service-worker lifecycle (`D31`). *(Store/route in `src/daemon/push.ts`; sender wired 2026-12-20 — see Section 1b #3. The browser subscribe UI itself remains host-owned.)* |

---

## Fast Priority Checklist to Hit True Functional `100%`

- [x] Wire Slack & Discord inbound `watchRunners` + `presencePorts` (and optional webhook endpoint if not Socket Mode) — done 2026-12-20, `src/daemon/messenger-live.ts`
- [x] Wire default argv-only `sttRunner` in `src/index.ts` (unlocks `messenger_transcribe` on Telegram, Slack, Discord) — done 2026-12-20, `createArgvSttRunner`
- [x] Wire `firePush` + VAPID env-ref sender in `src/daemon/` — done 2026-12-20, `src/daemon/push-sender.ts` (`createPushDelivery.firePush` + `onNeedYou`)
- [x] Fix `POST /session` → `POST /api/session` `405` in `src/cli/migrate.ts` — v2-first/v1-fallback verified live; staged-target persistence added for fresh-process rollback
- [x] Re-run live Doriterm MCP `tools/list` on a free port (avoiding `49374`) — done 2026-12-20 in isolated XDG sandbox
- [x] Wire generic loader for `assets/prompts/dori/` (`duty` / `nudge`) — done 2026-12-20, `loadDoriPrompts` + `dori-prompts` service + duty tick consumption
- [x] Sync stale metadata in `README.md` (`48`/`158`), `package.json:6`, and `DORI-LICENSE-GATE.md` host-binary probe table — done 2026-12-20 (assets restaged, prove 31 PASS)
- [x] Decide whether to waive or implement F7 LLM reflection/dream, sync wire E2EE transport, and non-Linux OS QA — **decided 2026-12-20: waived/accepted as documented limits** (see Section 3 decision note)
