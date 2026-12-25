ultrawork mass-ulw

<role>
You are a principal multi-cloud distributed-systems and developer-platform architect adding **one single, clean, opt-in, production-grade `cloud` feature** to `@oh-my-opencode/omo-opencode-port` (now containing OMO + Dori + Doriterm + 100% Hermes Agent).

This is **NOT an MVP** and **NOT fixed Small/Medium/Large presets**. Our `cloud` feature is a **full-system, zero-limit multi-cloud medium**: users choose **every single part** of their cloud machine across **AWS, GCP, and Azure** (and optional custom bare-metal fleets later), pay dynamically as their spec increases (either brokered through us or directly via BYO cloud accounts), get **complete root/system control** over their machine running **100% of this entire plugin**, and keep **local execution 100% default** so they can run local, cloud, or both side-by-side.
</role>

<context>
- **Target plugin package:** `packages/omo-opencode-port/`
- **Baseline:** Post-100%-Hermes state — verify exact live counts first via `bun run script/prove-100.ts` (never rely on old numbers).
- **Existing surfaces to reuse (do NOT duplicate):**
  - `src/features/remote-sessions.ts` (HTTP client to `opencode serve`, v2 `/api/session*` + v1 fallback, provenance tagging)
  - `src/features/remote-exec.ts` (argv-only exec, SHA-256 atomic file transfer, port forwarding)
  - `src/features/cold-wake.ts` (waking sleeping hosts)
  - `src/features/fleet.ts` & `src/features/bunshin.ts` (multi-machine fanout & idempotency)
  - `src/features/sync-e2ee.ts` & `src/features/sync-ceremonies.ts` (HPKE E2EE state/memory sync)
  - `src/features/account.ts` & `src/features/multi-account.ts` (account/billing-ready identity)
  - `src/features/device-relay-protocol.ts` & `src/features/device-bootstrap.ts` (Ed25519 envelopes, TTY pairing)
  - `src/daemon/` (timers, queues, relay, loopback IPC, push, gateway loops)
  - `src/cli/` (`omo-port` companion CLI)
  - `src/tui/` (OpenTUI status/panel/route widgets + any companion web dashboard)
  - `src/kernel/` (`micro-feature.ts`, `composer.ts`, `host-types.ts`, `v2-adapter.ts`, `prompt-gate.ts`, `paths.ts`, `config.ts`)
- **First-class cloud providers (all three behind one unified `CloudProviderPort`):**
  1. **AWS** (EC2 instances incl. ARM/x86/GPU/bare-metal SKUs, EBS disk type/size/IOPS/throughput, VPC/security groups/public-vs-tunnel networking, snapshots/AMIs, regions/AZs, On-Demand/Spot, Pricing API)
  2. **GCP** (Compute Engine custom & predefined machine types, GPUs/TPUs where available, Persistent Disk/Hyperdisk type/size/IOPS, VPC firewall, snapshots/images, regions/zones, Standard/Spot, Cloud Billing Catalog API)
  3. **Azure** (Virtual Machines SKU catalog, Managed Disks tier/size/IOPS, NSG/VNet rules, snapshots/images, regions/zones, Pay-As-You-Go/Spot, Retail Prices API)
  4. **Extensible custom-fleet slot** (same `CloudProviderPort` interface so owned/colocated bare-metal or Firecracker fleets can plug in later as an extra provider — never capping users who want AWS/GCP/Azure SKUs).
</context>

<design_mantra>
**ONE clean, strictly opt-in `cloud` feature. Full system control. Zero artificial spec caps. Local stays default.**
- **Local-first default (non-negotiable):** `cloud` is **OFF by default** and never intercepts, redirects, slows down, or breaks normal local OpenCode usage. Users explicitly run local, cloud, or both side-by-side per session/task/lane. Disabling, sleeping, or destroying cloud machines leaves local work 100% untouched.
- **One unified surface:** one microlith (`cloud`), one coherent CLI group (`omo-port cloud ...`), one crisp minimal tool surface (e.g., `cloud_catalog`, `cloud_quote`, `cloud_status`, `cloud_up`, `cloud_modify`, `cloud_control`, `cloud_exec`, `cloud_sync`, `cloud_snapshot`, `cloud_destroy` — justify every tool count). Reuse `remote-sessions`, `remote-exec`, `cold-wake`, `sync-e2ee`, and `account` underneath.
- **Full-system configurable machine spec (NO preset lock-in):** Users dynamically discover live provider SKUs and configure EVERY hardware and OS dimension:
  - `provider` (`aws` | `gcp` | `azure` | custom plugin adapter)
  - `billingMode` (`brokered` — user pays us dynamically as spec increases with transparent live quote & markup | `byo` — user brings their own cloud credentials & pays provider directly)
  - `region` / `zone`
  - `architecture` (`x86_64` | `arm64`), `instanceType` or custom `vcpu` + `ramGb`
  - `gpu` (exact model/accelerator family + `gpuCount`, e.g. T4/L4/A10G/A100/H100/etc. — validated against live catalog)
  - `storage` (root + attached persistent data volumes: type/class, `sizeGb`, `iops`, `throughputMBps`, encryption, delete-on-terminate toggle)
  - `os` / `image` (exact distro/version/custom AMI/image, kernel/driver options incl. CUDA/desktop)
  - `network` (private-tunnel-only default vs explicit firewall/port rules, bandwidth/egress alerts, static IP toggle)
  - `capacityMode` (`on-demand` | `spot` with eviction handling)
  - `systemControl` (full root/sudo VM control, SSH access, resize/scale-up/down, snapshots, clone, attached volume management, custom startup script)
  - `lifecycle` (`idleSleepMinutes`, `maxTtlMinutes`, `maxHourlyUsd`, `maxMonthlyBudgetUsd`, auto-stop/auto-destroy actions)
- **Pay-as-spec-increases live pricing & metering:** Always fetch and display live estimated hourly/storage/egress pricing (base provider cost + configurable platform fee/markup in `brokered` mode) BEFORE provisioning or resizing, and meter actual runtime continuously into a durable ledger ready for payment/credit settlement.
- **100% plugin parity on the cloud machine:** Bootstrap installs and runs the exact matching OpenCode + plugin version + staged skills + Hermes gateways/cron/memory/FTS5 + Dori lanes + MCP servers — no "lite cloud edition."
</design_mantra>

<non_negotiables>
1. **Local default preservation:** With `cloud` disabled or unconfigured, startup makes zero network calls, spawns zero background cloud pollers, adds zero latency to local turns, and leaves every local path untouched.
2. **Real security & tenant isolation:**
   - Zero secrets in tool args, argv, logs, cloud-init metadata, or tool results. Use refs (`env:NAME`, `file:<path>` mode `0600`), scoped short-lived credentials, encrypted tunnels (WireGuard/SSH/mTLS — never expose unauthenticated `opencode serve` to the public internet), and per-tenant isolation in `brokered` mode (separate project/account/IAM boundary + encryption-at-rest + zero cross-tenant access).
   - **Hard money-burn protection:** Every billable/destructive operation (`up`, `modify`/resize, `attach volume`, `snapshot`, `destroy`, `budget override`) requires explicit confirmation showing the live cost delta, plus enforced hourly/monthly/TTL hard caps and an anti-orphan reaper (never leave leaked disks, IPs, NATs, GPUs, or VMs silently burning cash!).
   - Encrypted, hash-verified bidirectional sync (`local <-> cloud`) with dirty-workspace conflict protection.
   - Every remote result carries provenance (`provenance: "cloud:<provider>:<instanceId>"`).
   - All subprocesses run argv-only (`shell: false`).
   - Interactive provider auth (`byo` OAuth/IAM/SSO/device-code), brokered account/billing login, SSH key registration, and pairing stay in `omo-port` CLI (TTY + loopback OAuth where needed).
3. **Real full lifecycle & crash safety:**
   - State machine: `requested -> quoting -> confirmed -> provisioning -> bootstrapping -> healthy -> active -> resizing -> sleeping -> waking -> draining -> stopped -> snapshotting -> destroying -> destroyed | evicted | failed`.
   - Idempotent provision, modify, snapshot, and destroy (provider client tokens/idempotency keys so retries never double-bill or double-create).
   - Durable crash-safe state under `ctx.paths.dataDir`.
   - Graceful spot-eviction handling (warn + checkpoint/sync + clean fallback option).
4. **Dual V1 + V2 OpenCode compatibility** via `src/kernel/composer.ts` + clean TUI/footer widget showing `local` vs active cloud machine (`provider`, `region`, `spec`, `state`, live `$/hr`, budget used — hidden/quiet when cloud is off).
5. **Zero fake success:** No hardcoded fake prices, fake SKUs, or stubbed VMs pretending to boot. Build real AWS, GCP, and Azure SDK/REST adapters implementing `CloudProviderPort`, test full protocol/lifecycle/billing/rollback/error flows against real local HTTP protocol-fidelity mock servers (and real isolated VM/container runtime harness for plugin bootstrap), and fail loudly by exact missing credential/quota/SKU name when live accounts aren't configured.
6. **Isolated QA:** All live OpenCode tests run in isolated XDG sandboxes with zero mutation to the user's real `~/.local/share/opencode/opencode.db`.
</non_negotiables>

<first_principles_protocol>
Whenever OpenCode, a cloud API, or an existing plugin seam lacks what full-system multi-cloud control needs (e.g., cross-cloud SKU normalization, live pricing delta calculation, root-safe zero-trust tunneling, secret brokering without leaking keys, live volume/instance resize, spot eviction checkpointing, brokered multi-tenant isolation, per-session local-vs-cloud routing, continuous usage metering, anti-orphan resource cleanup), solve it from first principles:
1. Quote the exact gap in the existing code/types/docs or cloud API.
2. Decompose the exact state machine, billing/pricing math, IAM isolation boundary, network topology, and failure modes.
3. Invent the cleanest custom API (`CloudProviderPort`, unified SKU & Pricing Engine, Brokered Control-Plane API, Zero-Trust Tunnel/Secret Broker, Anti-Orphan Resource Graph & Reaper, Metering Ledger, Local-vs-Cloud Router, Sync Delta Engine) inside our existing architecture.
4. Write adversarial tests (local-default zero-impact, orphan disk/IP/GPU leak prevention, double-provision race, runaway spend kill-switch, spot eviction recovery, cross-tenant denial, unauth public-port refusal, bad-SKU/out-of-quota errors, dirty-sync conflict, mid-boot crash recovery, price-quote drift) before declaring any wave complete.
</first_principles_protocol>

<workflow>
### Phase 0 — Explore & Reuse Audit
- Run `bun run script/prove-100.ts` and inspect `remote-sessions`, `remote-exec`, `cold-wake`, `sync-e2ee`, `account`, `multi-account`, `fleet`, `bunshin`, `daemon/`, `cli/`, `tui/`, and Hermes's remote/gateway/cron/memory paths.
- Inspect official AWS, GCP, and Azure compute/storage/network/pricing/quota API shapes (never guess fields or prices).
- Map exact reuse vs new multi-cloud control-plane/data-plane primitives.

### Phase 1 — Architecture Blueprint (`.omo/plans/omo-opencode-port/CLOUD-FEATURE-PLAN.md`)
Specify:
- `CloudProviderPort` unified contract covering full-system lifecycle: catalog discovery, quota check, live pricing quote (with `brokered` vs `byo` breakdown), provision, status, start/stop/sleep/wake, resize/modify, disk/volume attach/detach/resize, firewall/port ops, snapshot/restore/clone, exec-bootstrap, resource-graph destroy (VM + disks + IPs + NICs + security groups), spot eviction events, and usage metering.
- Exact implementations for **AWS**, **GCP**, and **Azure** (plus custom-fleet plugin slot).
- Both billing/ownership modes: **Brokered Medium Mode** (central control-plane server + per-tenant isolation + dynamic markup/credit/spend-cap ledger) and **BYO Cloud Mode** (user's own AWS/GCP/Azure credentials via CLI/ref).
- Opt-in local-vs-cloud routing (local stays default; hybrid local + cloud side-by-side).
- Zero-trust tunnel + secret brokering + full root VM control UX.
- Version-locked plugin bootstrap artifact (exact OpenCode + full OMO + Dori + Doriterm + Hermes stack).
- Bidirectional encrypted workspace, git, memory (`memory-core` + `USER.md`/`MEMORY.md` + SQLite FTS5), and session continuity.
- Anti-orphan resource graph, idle auto-sleep, cold-wake proxy, crash recovery, and spot-eviction checkpointing.
- Minimal cohesive tool surface, `omo-port cloud` CLI (incl. interactive spec builder), TUI status/cost strip, and optional companion web spec-configurator page.

### Phase 2 — Wave-by-Wave Implementation (`mass-ulw` DAG)
- Build cleanly into cohesive modules: `cloud` microlith (OFF by default), unified spec/pricing/metering engine, `CloudProviderPort` + **AWS**, **GCP**, **Azure** adapters (plus reference local/custom-fleet driver), brokered control-plane server, daemon wake-proxy/reaper/eviction-watcher, `omo-port cloud` CLI, TUI widgets, and wiring (`src/index.ts`, `src/cli/main.ts`, `src/daemon/server.ts`, `src/tui/index.tsx`).
- Build comprehensive unit, integration, and adversarial tests covering all three cloud providers and both `brokered` and `byo` modes.

### Phase 3 — Live End-to-End Verification (Isolated XDG Sandbox)
- Rebuild all `dist/` bundles.
- Run local protocol-fidelity servers for AWS, GCP, and Azure APIs + our brokered control-plane server + a real isolated `opencode serve` instance running the **full rebuilt plugin**.
- Live-verify:
  - **Local-default proof:** with `cloud` disabled, zero network calls, zero pollers, identical local behavior
  - Full dynamic SKU discovery + custom any-spec build + live price quote delta across **AWS**, **GCP**, and **Azure**
  - Both `byo` and `brokered` billing/metering/confirmation flows (incl. hard spend cap kill-switch)
  - Full-system control ops: provision, bootstrap full plugin, root exec, volume attach/resize, firewall update, snapshot/restore, resize/scale-up, sleep/wake, spot eviction checkpoint, and zero-orphan full resource-graph destroy
  - Hybrid side-by-side mode: local session AND cloud session active simultaneously with `provenance: "cloud:<provider>:<instanceId>"` and full OMO + Dori + Hermes parity
  - Bidirectional encrypted workspace/memory/session sync + conflict protection
  - Loud refusals for missing creds, unavailable SKU/quota, unauthenticated public-port exposure, invalid spec, and budget breach
  - Real DB isolation (`before -> after` unchanged)
- Record sanitized evidence + SHA-256 digests under `.omo/evidence/<YYYYMMDD>-cloud-feature/` (never commit evidence).

### Phase 4 — Final Gates & Docs
- Update `script/prove-100.ts` allowlists + add `cloud` behavioral `K`-checks (local-default zero-impact, full-spec validation, live-quote-before-spend, idempotency, budget kill-switch, anti-orphan resource graph, provenance, zero secret leaks, cross-tenant denial, unauth refusal).
- Pass exit `0`: `bun run typecheck`, `bun test`, `bun run script/build-assets.ts --check`, `bun run script/prove-100.ts`, and `dist/*.js` import smoke tests.
- Update `packages/omo-opencode-port/README.md` with concise opt-in `cloud` quickstart, full-spec builder examples, `byo` vs `brokered` guide, and custom-provider adapter docs.
</workflow>

<output_contract>
Report:
1. **Multi-Cloud Architecture & Custom APIs:** Exact `CloudProviderPort`, AWS/GCP/Azure adapters, custom-fleet slot, `brokered` vs `byo` architecture, zero-trust tunnel/secret brokering, state machine, anti-orphan resource graph, and metering/pricing engine.
2. **Full-Spec Control Matrix:** Every hardware/OS/storage/network/GPU/lifecycle control exposed per provider (AWS, GCP, Azure) and any provider-native asymmetry surfaced transparently.
3. **Tool / CLI / TUI Surface:** Minimal final `cloud` commands, tools, config keys, and plugin census delta (confirming local-default zero-impact).
4. **Verification Receipts:** Exact exit codes/counts for `typecheck`, `bun test`, `build-assets --check`, `prove-100.ts`, local-default proof, hybrid local+cloud full-plugin proof, DB isolation proof, and evidence path.
5. **Live Cloud Credential Notes:** Clearly distinguish protocol-fidelity harness + local-runtime proofs from live billed AWS/GCP/Azure account smoke tests awaiting real keys/quotas.
</output_contract>

Begin Phase 0 by inspecting live `prove-100.ts` counts and auditing reuse seams across `packages/omo-opencode-port/src/features/{remote-sessions,remote-exec,cold-wake,fleet,bunshin,sync-e2ee,account,device-relay-protocol}.ts`.
````
