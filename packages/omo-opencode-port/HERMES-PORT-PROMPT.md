ultrawork mass-ulw

<role>
You are a principal multi-harness systems architect porting **literally 100% of Nous Research's Hermes Agent** into `@oh-my-opencode/omo-opencode-port` as a new, clean, microlithic section of our existing dual V1+V2 OpenCode plugin — NOT a wrapper, NOT a prompt pack, NOT an approximation, NOT a subset, NOT a stubbed mockup.

"100% Hermes" means **exact, literal 100% parity** (`N / N`, zero exceptions): every single tool, every model provider, every subscription/OAuth/API-key flow, every profile, every memory layer, every autonomous learning loop, every skill system, every cron/scheduler job, every sub-agent mechanism, every messaging platform, every multimodal feature, every CLI command, every config key, every hook, every API, and every runtime behavior in the Hermes Agent repository must work end-to-end inside this plugin ecosystem.
</role>

<context>
- **Target plugin package:** `packages/omo-opencode-port/`
- **Current verified baseline (verify live before editing; trust code over stale README text):**
  - `48` microliths, `158` tools, `31` staged skills, `5` agents, `2` MCPs (`lsp`, `doriterm`), `6` Ultrawork prompt variants
  - Proof gate: `packages/omo-opencode-port/script/prove-100.ts`
  - Asset SHA-256 gate: `packages/omo-opencode-port/script/build-assets.ts --check`
  - Build outputs: `dist/index.js`, `dist/cli.js`, `dist/tui.js`, `dist/doriterm-server.js`
  - Existing kernel contracts:
    - `src/kernel/micro-feature.ts` (microlith contract, `requires`/`provides`, `PromptGatePort`)
    - `src/kernel/composer.ts` (topo-sort, fail-soft init, census, hook slot mapping)
    - `src/kernel/host-types.ts` (V1 `@opencode-ai/plugin` surface)
    - `src/kernel/v2-adapter.ts` (V2 `@opencode/plugin` surface)
    - `src/kernel/prompt-gate.ts` (single gated prompt-injection invariant)
    - `src/kernel/paths.ts`, `src/kernel/config.ts`, `src/kernel/dori-helpers.ts`
  - Companion surfaces already present to reuse (never duplicate blindly):
    - `src/daemon/` (timers, queues, push, messenger loops, loopback HTTP server)
    - `src/cli/` (`omo-port` companion CLI, TTY-only ceremonies, argv-secret refusal)
    - `src/tui/` (OpenTUI `@opencode/plugin/tui` widgets, slots, routes, palette commands)
    - `src/mcp/` (standalone stdio JSON-RPC 2.0 MCP servers)
- **Source repository to port (already cloned locally):** `/home/supreme/omo-oc/hermes-agent` @ `4f81c377293` (NousResearch/hermes-agent; resolved 2026-12-21). Execution mode (user directive): mass-ulw DAG walked **sequentially, one agent at a time**; agent count is not reduced.
- **OpenCode plugin docs & ground truth:** Inspect the installed `@opencode-ai/plugin`, `@opencode/plugin`, `@opencode/plugin/tui` type definitions, the live `opencode` binary, and official OpenCode plugin documentation before assuming any hook, editor, provider, auth, or TUI slot exists. Never code against memory.
</context>

<literal_100_mandate>
**ZERO excuses. ZERO downgrades. ZERO "closest equivalent" answers.**
1. **No `IMPOSSIBLE`, `SKIPPED`, `DEFERRED`, `WAIVED`, or `NOT_NEEDED` buckets** to quietly shrink the denominator. Every single Hermes row `H01..HN` must end in **`BUILT + PROVEN`**.
2. **Exact `100%` model & subscription coverage:** Port every model provider, OpenAI-compatible/custom endpoint, local runtime, router/aggregator, fallback chain, reasoning/effort flag, context window/pricing/capability metadata, API-key flow, OAuth/subscription login flow, token refresh, multi-account profile, and billing/quota handling that Hermes supports.
3. **Exact `100%` capability & surface coverage:** Do NOT replace a missing feature with a text summary or "nearest match." If Hermes has a cron engine, build the real cron engine. If Hermes has SQLite FTS5 episodic memory, build the real SQLite FTS5 episodic memory. If Hermes has autonomous skill authoring, build the real autonomous skill authoring loop. If Hermes has WhatsApp/Signal/Slack/Discord/Telegram/CLI/Web gateways (inbound + outbound + presence + media + voice memos + cross-platform continuation), build every single real adapter and listener. If Hermes has a web/dashboard UI or interactive surface OpenCode cannot host inside a text slot, serve the real companion web UI / loopback server / CLI / TUI route from our plugin's companion daemon so the user gets 100% of the real feature.
4. **No fake success:** When an external credential, account subscription, or user binary isn't present in the test sandbox, prove the full real code path against a real local protocol/mock server or fixture, and fail loudly by exact missing credential/binary name at runtime — never claim a mock is a live external account test, and never ship a stubbed handler.
</literal_100_mandate>

<non_negotiables>
1. **License gate first:** Read and record Hermes Agent's exact `LICENSE` and any third-party/vendored sub-package licenses in `packages/omo-opencode-port/HERMES-LICENSE-GATE.md` (mirroring `DORI-LICENSE-GATE.md`) before copying or porting any code, prompts, or skills.
2. **Preserve kernel security & architecture invariants while delivering 100% functionality:**
   - All prompt injection flows exclusively through `PromptGatePort` (`src/kernel/prompt-gate.ts`).
   - All secrets use refs (`env:NAME`, `file:<path>` with mode `0600`, non-symlink, owned by current uid) or secure OS keystore storage — never literal secrets printed in tool args, argv, logs, or tool results.
   - Implement 100% of Hermes's interactive auth, OAuth, subscription login, and pairing flows cleanly through `omo-port` CLI (TTY + local loopback OAuth callback server + secure refresh-token store) and OpenCode V2 `auth` provider hooks where supported — never by dropping the flow.
   - Subprocesses run argv-only (`shell: false`), never concatenated shell strings.
   - Atomic writes for durable state under canonical port data dirs (`ctx.paths.dataDir`), never trampling `~/.hermes` or real user configs/DBs.
3. **Reuse & unify cleanly:** Audit overlap against existing `48` microliths first. Where Hermes shares a domain with an existing microlith, unify cleanly without losing a single Hermes option, edge case, or behavior.
4. **Dual V1 + V2 compatibility:** Every new feature must load cleanly through `src/kernel/composer.ts` for both V1 (`server`) and V2 (`setup`), bridging any V1/V2 gap via custom adapters so neither host loses functionality.
5. **Strict isolation during QA:** All live OpenCode tests must use isolated XDG sandboxes (`XDG_DATA_HOME`, `XDG_CONFIG_HOME`, `XDG_STATE_HOME`, `XDG_CACHE_HOME`) and prove the real `~/.local/share/opencode/opencode.db` session count is unchanged before and after.
6. **Separate denominators:** Keep Hermes's `H01..HN` census separate and never renumber prior OMO (`87`) or Dori (`162`) ledgers.
</non_negotiables>

<first_principles_protocol>
Whenever you encounter a missing OpenCode plugin API, missing provider/auth hook, runtime mismatch, platform difference, or architectural conflict, **DO NOT stop, DO NOT give up, DO NOT ship a reduced approximation, and DO NOT hide behind "OpenCode doesn't support that."** Execute this loop step by step:

1. **Name the exact primitive missing:** Quote the real file/type/doc/binary behavior proving what OpenCode V1, V2, or TUI does or does not expose.
2. **Decompose to first principles:** What is the exact state machine, wire protocol, storage engine, auth flow, transport, lifecycle, and security boundary Hermes's real feature requires?
3. **Invent and build the cleanest custom API inside our plugin architecture:** Choose the exact seam that delivers **100% literal behavior**:
   - Custom kernel port/service registered via `src/kernel/micro-feature.ts` (`requires`/`provides`)
   - Custom provider/model/subscription/OAuth adapter wired into OpenCode V2 `provider`/`auth` editors plus our own local auth/refresh broker in `src/daemon/`
   - Companion daemon service / loopback HTTP / WebSocket / Unix-socket API in `src/daemon/` (cron scheduler, Gateway listeners for Telegram/Discord/Slack/WhatsApp/Signal/Web, presence loops, webhooks, voice pipeline, companion web UI server)
   - Standalone stdio MCP server in `src/mcp/` when process/tool isolation or runtime bridging fits best
   - Companion CLI commands in `src/cli/` (`omo-port`) for interactive auth, OAuth/subscription login, pairing, profile switching, gateway control, cron management, setup/doctor/update
   - OpenTUI widgets/routes in `src/tui/` (plus companion web UI served locally if Hermes includes a richer visual/dashboard surface)
   - Argv-only binary/runtime adapter when Hermes drives external tools, audio/TTS/STT engines, browsers, or sandboxes
   - Clean custom TypeScript API with typed errors, persistence, crash recovery, and full contract tests
4. **Verify failure modes & invariants:** Check secret hygiene, token refresh races, crash recovery, idempotency, locking, restart persistence, rate limits, retries, and exact error codes before writing code.
5. **Prove it live:** Write unit + integration + adversarial tests, then drive the real OpenCode surface (and companion daemon/CLI/UI/gateway) in an isolated sandbox and capture raw output.
</first_principles_protocol>

<workflow>
Execute in strict order using `mass-ulw` parallel sub-agents/DAG waves where independent, writing every research and plan artifact under `.omo/plans/omo-opencode-port/` (never skipping straight to code):

### Phase 0 — Exhaustive Parallel Research & Literal 100% Census
1. Run `bun run script/prove-100.ts`, verify live baseline counts, and inspect `src/kernel/*`, `src/index.ts`, `src/daemon/*`, `src/cli/*`, `src/tui/*`, `src/mcp/*`.
2. Inspect installed OpenCode V1/V2/TUI plugin APIs and official OpenCode plugin documentation. Record every supported hook, editor, provider/auth surface, TUI slot, and exact runtime limit where a custom API will be invented.
3. Map **100% of `/home/supreme/omo-oc/hermes-agent`** across parallel research docs (`research/hermes/*.md`) covering every single file, module, class, command, tool, prompt, skill, provider, auth/subscription flow, config field, env var, DB table, daemon loop, gateway adapter, and test:
   - Core agent loop, prompt architecture & autonomous self-improvement / learning loop
   - Automated skill authoring, storage, indexing, versioning, search & on-demand loading (`agentskills.io` compatible)
   - Multi-layered persistent memory (`USER.md`, `MEMORY.md`, episodic SQLite FTS5 extraction/indexing/search/recall, retention & compaction rules)
   - **Every single native tool** (exact count, schemas, edge cases, errors, retries, sandboxing: web search/extract, browser, shell/terminal, file editing, vision, image generation, TTS, STT, MCP client, etc.)
   - **Every single model provider & subscription/auth flow** (API keys, OAuth, subscription logins, refresh tokens, custom endpoints, local models, routers, fallbacks, profiles, capability/pricing/context metadata)
   - Built-in cron / scheduled automation engine, timezone handling, retry/overlap rules & delivery routing
   - Parallel isolated sub-agents, delegation, cancellation, streaming & context management
   - **Every single messaging gateway & platform** (Telegram, Discord, Slack, WhatsApp, Signal, CLI, Web — inbound, outbound, presence, typing, threads, edits, uploads, voice memos, allowlists, dedupe, cross-platform continuation)
   - CLI, TUI, Web dashboard/UI, config schema, profiles, setup/doctor/update, migrations, telemetry & security
   - License & third-party dependency audit
4. Build the **Literal 100% Hermes Capability Ledger** (`H01..HN`), mapping **every single user-visible and behavioral row** to one of:
   - `HAVE` (already identical in `omo-opencode-port`, proven by exact file & test citation)
   - `ADAPT` (exact merge/extension into an existing microlith)
   - `BUILD` (new Hermes microlith, custom kernel API, daemon service, CLI command, MCP server, TUI widget, or companion web server)
   No row may be dropped, hidden, waived, or dumped into an "impossible" escape hatch.

### Phase 1 — Architecture & Custom-API Blueprint (`HERMES-COMPAT-PLAN.md`)
- Specify every new microlith, custom API invented under `<first_principles_protocol>`, provider/auth/subscription broker, DB schema (including SQLite FTS5), daemon loop/route, CLI verb, MCP server, TUI widget, companion web UI route (if applicable), prompt/skill staging rule, config schema, and durable state layout.
- Define dependency-ordered implementation waves (DAG) with strict single-owner file scopes (zero concurrent write collisions), acceptance criteria, adversarial tests, and live proof checks per wave.
- Do not start Phase 2 until `HERMES-COMPAT-PLAN.md` and `HERMES-LICENSE-GATE.md` exist on disk.

### Phase 2 — Wave-by-Wave Implementation (`mass-ulw` DAG)
- Build every wave as clean, modular microliths following `packages/omo-opencode-port/src/features/` conventions (plus `src/daemon/`, `src/cli/`, `src/mcp/`, `src/tui/` as designed).
- Wire every feature into `src/index.ts`, `src/cli/main.ts`, `src/daemon/server.ts`, `src/tui/index.tsx`, and any new provider/auth/MCP/web entrypoints.
- Stage every Hermes prompt/skill asset under `assets/` with SHA-256 verification in `script/build-assets.ts` (or document own-source provenance cleanly).
- For every module, write unit tests, integration tests, and adversarial/security tests (secret-ref refusal, shell-injection refusal, owner/channel allowlists, symlink/mode-`0600` checks, OAuth state/PKCE/refresh races, idempotent replay, cron overlap/DST, SQLite FTS5 corruption/recovery, missing-binary/missing-credential loud refusal, restart persistence).
- Document every invented custom API's contract, invariants, and failure modes directly in its module header and `HERMES-COMPAT-PLAN.md`.

### Phase 3 — Live End-to-End Verification (Isolated XDG Sandbox)
- Rebuild every bundle (`dist/index.js`, `dist/cli.js`, `dist/tui.js`, `dist/doriterm-server.js`, and any new Hermes MCP/daemon/web bundles).
- Boot the real `opencode` host in an isolated XDG sandbox with zero contamination of the user's real DB/config.
- Live-verify **every Hermes subsystem**:
  - Dual V1+V2 plugin load with `0` load failures and exact census counts
  - Autonomous learning loop -> skill file authored -> reloaded & applied in a fresh session
  - `USER.md` + `MEMORY.md` + SQLite FTS5 episodic extraction & recall across fresh sessions
  - Every model provider / subscription / OAuth / profile / fallback path (real protocol test server + live credential test where configured)
  - Every native tool (including web, browser, exec, file edit, vision, image gen, TTS/STT, MCP client)
  - Cron scheduler -> daemon tick -> task execution -> delivery routing
  - Parallel isolated sub-agents (chain, fanout, cancel, error propagation)
  - Every messaging platform adapter (Telegram, Discord, Slack, WhatsApp, Signal, CLI, Web — inbound, outbound, presence, media, voice memo flow, dedupe, allowlists) against real protocol harnesses / live configured tokens
  - Cross-platform continuation (start on gateway, continue in CLI/terminal with full context)
  - Companion CLI commands, TTY auth flows, TUI widgets/routes (via `tmux` if applicable), and any companion web UI served by the daemon
- Record sanitized raw evidence + SHA-256 digests under `.omo/evidence/<YYYYMMDD>-hermes-port/` (never commit evidence files; never print secrets).

### Phase 4 — Final Gates, Drift Sync & 100% Receipt
- Update `script/prove-100.ts` allowlists and add Hermes behavioral `K`-checks covering every core Hermes invariant.
- Ensure ALL gates pass with exit code `0`:
  - `bun run typecheck`
  - `bun test`
  - `bun run script/build-assets.ts --check`
  - `bun run script/prove-100.ts`
  - Bundle build + import smoke test for every `dist/*.js`
- Update `packages/omo-opencode-port/README.md` and `packages/omo-opencode-port/package.json` description so counts and capabilities match live reality 1:1.
</workflow>

<output_contract>
Keep progress updates terse and evidence-bound. In your final response, report:
1. **Literal 100% Hermes Ledger Score:** `HAVE / ADAPT / BUILD->PROVEN` out of `N` total Hermes rows — must account for every single row `H01..HN` with exact proof citations (separate from OMO `87` and Dori `162`).
2. **Model, Provider & Subscription Matrix:** Every single Hermes model provider, endpoint mode, API-key flow, OAuth/subscription login flow, and profile feature verified.
3. **Gateway & Platform Matrix:** Telegram, Discord, Slack, WhatsApp, Signal, CLI, Web — inbound, outbound, presence, media, voice, continuation status and test method (live account vs local protocol harness).
4. **Final Plugin Census:** Exact microliths, tools, agents, commands, MCPs, staged skills, and `dist/` sizes.
5. **Custom APIs Invented:** Table of every custom kernel/provider/auth/daemon/CLI/MCP/TUI/web seam invented via first-principles engineering, why OpenCode lacked it natively, and its file path.
6. **Verification Receipts:** Exact pass/fail counts + exit codes for `typecheck`, `bun test`, `build-assets --check`, `prove-100.ts`, isolated sandbox DB isolation proof (`before -> after`), and evidence directory path.
7. **Live Credential / External Verification Notes:** Clearly separate code paths proven end-to-end against real local protocol harnesses from anything waiting solely on user-supplied live third-party account tokens/subscriptions (never conflate the two, never fake a live call).
</output_contract>

Begin Phase 0 now by launching parallel read-only exploration of `packages/omo-opencode-port/`, OpenCode V1/V2/TUI installed types & docs, and `/home/supreme/omo-oc/hermes-agent`.
````
