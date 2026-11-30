import { describe, expect, it } from "bun:test"
import { existsSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import bundleBudget from "../bundle-budget.json"

const packageRoot = fileURLToPath(new URL("..", import.meta.url))
const builtExtensionPath = join(packageRoot, "plugin", "extensions", "omo.js")

// PLAN TARGET (todo 17e): the built omo.js must stay at or under 700,000 bytes.
//
// The extension inlines every component's third-party dependency tree into ONE non-split file
// (zod v4 ~477 KB, jsonc-parser ~263 KB, posthog-node ~175 KB, js-yaml ~100 KB),
// so an unminified build is ~1.28 MB. The budget is met by minifying that single-file output
// (measured ~695 KB): a within-file, semantics-preserving transform that leaves the one-file loader
// topology unchanged - unlike code-splitting, which emits sibling chunks and would require live Senpi
// loader validation this focused repair cannot perform. `bundle-purity.test.ts` still enforces the
// peer/leak boundary against the minified import shape, so minification cannot silently smuggle a
// non-peer dependency past the guard.
// Raised 700,000 -> 710,000 for plan subagent-session-resume-revival: the twenty suspend/revive
// feature commits (scoped revival, batch admission, suspension shutdown, respawn specs) grew the
// minified bundle from 678,227 to a measured 706,927 bytes (pinned bun 1.3.12). This is plan-scoped
// feature code, not dependency bloat - no new third-party dependency was inlined.
// Raised 880,000 -> 1,000,000 for plan memory-v2-active-learning: the v2 wave lands the active-learning
// runtime on top of the ported engine (nudge wiring + GitMemoryRepo.log, durable facts queue + quick-pinned
// extractor, dream selector/persona/decision module, people cards + palace panel, the detached run supervisor
// with its IC-8 containment, soul notices, and the LOC-split refactor that re-exported the same code through
// cohesive sibling modules). bundle-purity still passes with no new third-party dependency inlined - verified
// against origin/dev package manifests. Measured 974,066 bytes after minification; 1,000,000 leaves ~2.7%
// headroom without inviting unrelated bloat.
// Raised 1,000,000 -> 1,050,000 at merge time: dev's beta.5 + Windows-CI + native-telemetry wave
// (34 commits) grew the shared single-file bundle past 1MB independently. The merged artifact measures
// 1,000,377 bytes; 1,050,000 preserves explicit headroom per this comment's own rule (never the failing
// value). Still no new third-party dependency - bundle-purity green against the merged manifest.
// Raised 710,000 -> 880,000 for plan letta-memory-parity-port: the new `memory` component ports the
// full Letta-Code local memory engine (git-backed MemFS, memory tool, prompt
// compiler, reflection/dreaming worker + state machine, palace viewer, transcript search, git sync
// mirror) plus the harness-neutral `@oh-my-opencode/memory-core` package. It is a single self-contained
// user feature wired into the extension entry; the imports span the whole engine (nothing accidental
// inlined, no new third-party dependency added). Measured 863,893 bytes after minification. Headroom to
// 880,000 leaves margin for follow-up memory polish without inviting unrelated bloat.
// Raised 1,050,000 -> 1,100,000 for plan omo-thread-tools (PR #7456): registering the six-tool `thread`
// family (tools, live socket surface, component) pulls the already-shipped addressing, address-book,
// reader, receipts, mailbox and metadata seams into the entry for the first time. First-party code only -
// bundle-purity stays green with no new third-party dependency inlined. Measured 1,068,655 bytes after
// minification on top of dev's 1,031,755; 1,100,000 keeps ~2.9% headroom rather than the failing value.
// Raised 1,100,000 -> 1,140,000 for plan omo-senpi-role-names (model profiles): the `model-profile`
// component (builtin profile table, chain resolver, session-apply wiring) enters the entry for the
// first time. First-party code only - `bundle purity` stays green on both cases and no dependency
// manifest changed (`git diff origin/dev...HEAD -- package.json packages/omo-senpi/package.json` is
// empty). Measured 1,105,921 bytes after minification on top of dev's 1,098,205; 1,140,000 keeps ~3%
// headroom rather than the failing value.
// Raised 1,140,000 -> 1,180,000 for memory strict-YAML frontmatter (#8179): the memory-core writer
// grew a scalar grammar, a shared validation gate, and the one-time legacy normalizer, all first-party
// (the `yaml` package was rejected for the runtime precisely because it would have cost ~119 KB here;
// it is a devDependency oracle only). bundle-purity stays green and no third-party dependency was
// inlined. Measured 1,144,862 bytes after minification on top of dev's 1,136,265 (linux/amd64, bun
// 1.4.2); 1,180,000 keeps ~3% headroom rather than the failing value.
// Raised 1,180,000 -> 1,220,000 for the Kibitzer bounds wave (#8335 incremental candidate collection,
// #8336 sidecar grep budgets, #8337 shutdown and wake caps): the per-entry mention index, the
// normalized-haystack memo, the stat-gated HEAD and ledger probes, the grep budget/abort/gitignore
// paths and the drain race plus wake clamps are all first-party code, and the dependency manifests are
// byte-identical to pre-wave dev (`git diff 879a8b791...HEAD -- package.json bun.lock
// packages/*/package.json` is empty). The wave grew the minified bundle 1,175,406 -> 1,181,607
// (linux/amd64, node 24 + bun 1.4.2), and the previous ceiling had only 4,594 bytes of slack left
// before it. 1,220,000 keeps ~3.2% headroom rather than the failing value.
// Raised 1,220,000 -> 1,300,000 for the within-minor dependency refresh: this is the first raise caused
// by third-party growth rather than first-party code, so it is recorded as such. No dependency was ADDED
// - bundle-purity stays green and the inlined set is unchanged - but the refresh moves versions the
// extension already inlines, and zod dominates: 4.4.3 -> 4.6.5 alone grows 4,558,122 -> 6,140,311 bytes
// unpacked, with js-yaml 5.0.0 -> 5.4.2 (+158,792) and posthog-node 5.51.1 -> 5.52.4 (+17,303) behind it.
// Measured in a node:24-bookworm container on bun 1.4.2 by building the SAME source tree twice, once with
// dev's manifests and once with this branch's: dev rebuilds byte-identically to the committed 1,202,188
// and this branch rebuilds to 1,260,200 (+58,012, +4.8%), so the growth is attributable to the versions
// and not to the build host. 1,300,000 keeps ~3.2% headroom rather than the failing value. Trimming it
// back needs a lazy-load or split of the inlined validator, which is a refactor and not a version bump.
// Raised 1,300,000 -> 1,340,000 for model-profile request-auth (#8881): the session-start walk gains
// the two-stage credential probe (`request-auth.ts`: per-account resolution honoring a pin, then the
// model's request configuration, plus the redacting diagnostic) and the surface-aware notice module
// (`notice.ts`). First-party code only - the dependency manifests are unchanged and bundle-purity stays
// green. dev measured 1,297,500 with 2,500 bytes of slack left under the previous ceiling; this branch
// measures 1,301,126 after minification (macOS arm64, bun 1.4.2). 1,340,000 keeps ~3% headroom rather
// than the failing value.
// Raised 1,340,000 -> 1,420,000 for computer use (#8893): the `computer-use` component and the first-party
// `@oh-my-opencode/senpi-desktop-{protocol,engine,prelude,service,tool}` workspaces enter the entry (the
// computer tool, its eval-kernel prelude assets, the engine client and runtime). Their only third-party
// dependency, typebox, was already inlined; bundle-purity stays green. Measured 1,380,186 bytes after
// minification (darwin/arm64, bun 1.4.2); 1,420,000 keeps ~2.9% headroom rather than the failing value.
// Raised 1,420,000 -> 1,460,000 for per-session task hosts (#9110): shard routing and socket naming, the
// per-host crash notice, host pre-warm, endpoint-aware thread tools and crash telemetry. First-party code
// only - no manifest changes, bundle-purity stays green. dev measured 1,414,341 (5,659 bytes of slack left
// under the previous ceiling); this branch measures 1,420,760 (+6,419) after minification (linux/amd64 and
// darwin/arm64, bun 1.4.2). 1,460,000 keeps ~2.8% headroom rather than the failing value.
// Raised 1,460,000 -> 1,500,000 because the ceiling ran out under queued work: dev measured 1,458,902 (1,098
// bytes of slack) and the next bundled PR (#9506) measured 1,460,040. First-party code only: the third-party
// bytes inlined into omo.js are identical since #9110 (410,624 before minification on both trees), and
// bundle-purity stays green. Rebuilding #9110's merge (473e8f3582) and dev (4fef77bd3f) today, the growth is
// mostly the session gateway (thread component, +79,263 bytes before minification), then memory-core
// (+16,326), omo-native (+12,852), the memory component (+9,517) and claude-code (+6,535). dev rebuilds to
// 1,458,902 in a linux/amd64 node 24 + bun 1.4.2 container and on darwin/arm64 (bun 1.4.2) alike. The queued
// bundled PRs add about 15 KB (#9429 +11,018 measured), so 1,500,000 keeps ~2.8% headroom over dev and ~1.7%
// after that queue, rather than the failing value. Splitting the largest components is tracked separately
// in #9515 so this ceiling stops moving with every feature.
// Reduced for #9515: lazy /doctor and /memfs keep maintenance code in sidecars.
// Bun 1.4.2: tracked dev 1,451,838 -> 1,443,567 bytes (8,271 removed);
// 1,487,000 leaves approximately 3% headroom. Other memory/thread/LSP slices remain follow-up.
// Raised 1,487,000 -> 1,530,000 for the memory secret boundary (#9653): the evasion-resistant scanner
// (normalised shadow, span mapping, PEM and split-key classes), the staged-index commit gate and its
// refusal error, and the redaction at every memory injection point. All of it is first-party code on hot
// paths (every compile, recall and commit), so it cannot move to a lazy sidecar the way /doctor and /memfs
// did; the reflection history scan is the one part only maintenance runs need, and it is small. The
// dependency manifests are unchanged (`git diff origin/dev...HEAD -- package.json bun.lock
// packages/*/package.json` is empty) and bundle-purity stays green. dev measured 1,483,025 (3,975 bytes of
// slack left under the previous ceiling); this branch measures 1,489,889 (+6,864) after minification
// (linux/amd64, node 24 + bun 1.4.2). 1,530,000 keeps ~2.7% headroom rather than the failing value.
// Raised 1,530,000 -> 1,546,000 in the standalone measured budget PR for #9912.
// Committed dev grew 1,302,597 -> 1,528,440 bytes over 14.06 days; this +16 KB
// leaves 17,560 bytes of slack (~1-2 days at the observed rates), not weeks.
// Raised 1,546,000 -> 1,550,000 in a standalone measured budget PR for #10182 (session_summary, #10184).
// The per-session summary replaces per-turn usage events, so it runs on every assistant turn and every
// session shutdown in the entry bundle (rollup window, crash-safe rollup store, schema); it cannot move to a
// lazy sidecar the way /doctor and /memfs did. A table-driven rewrite already trimmed what it could. The
// dependency manifests are unchanged. Committed dev measures 1,539,513 bytes; the #10184 branch measures
// 1,547,296 (+7,783) after minification (linux/arm64, node 24 + bun 1.4.2). 1,550,000 is the measured need
// plus a 2,704-byte margin, so later growth still has to justify itself rather than ride on slack.
// Reduced for #9915: the PostHog SDK now lives in a lazy sidecar.
// Canonical linux/amd64, Bun 1.4.3 after merging dev: 1,553,891 -> 1,396,636 bytes (-157,255).
// 1,424,569 = ceil(1,396,636 * 1.02), locking in the saving with 2% headroom.
// Raised 1,424,569 -> 1,450,000 in a standalone measured budget PR for the serialized memory-sync bundle batch
// (#10824, #10785, #10763, #10627, #10630, #10772, #10047, #10694, #10675): memory-sync receive path and
// device keys, device-session binding, claim-receipt entry glue, doctor --models / exclude_models, i18n.
// Committed dev measures 1,423,122 bytes; the batch integration head measures 1,444,459 (+21,337) after the
// canonical regen (linux container, node 24 + bun 1.4.3). Cold start is unchanged: importing the entry bundle
// takes 116.37 ms on dev vs 114.65 ms on the batch (min of 11, interleaved, same host).
// 1,450,000 is the measured need plus a 5,541-byte margin. #10860 wins the bytes back by lazy-loading what
// startup does not need (target revised by the next entry: back to 1,450,000 via #10902).
// Raised 1,450,000 -> 1,490,000 in a standalone measured budget PR for bundle-train batch #2 (20 cars: memory
// recall/authority/agreements, gzip early session, git-lock kernel liveness, provider-count telemetry, senpi-task fixes).
// MEASURED: batch #1 head 1,444,821 B -> batch #2 head 1,485,607 B (+40,786) after the canonical regen (linux container,
// node 24 + bun 1.4.3, two hosts byte-identical). Cold start, fresh bun importing the built entry, interleaved, same host,
// 31 runs each: min 126.37 -> 136.63 ms, p10 145.76 -> 145.94 ms, median 176.13 -> 186.27 ms.
// 1,490,000 is the measured need plus a 4,393-byte margin. #10902 (Fixes #10860) moves the memory slash commands and the
// memory-sync device account into lazy sidecars: measured on this batch's head, omo.js 1,485,607 -> 1,439,434 B (-46,173),
// so that PR sets this ceiling back to 1,450,000. The commands sidecar alone (-33,263) would leave it ~2.3 KB over.
// Reset to 1,450,000 by #10860: eleven memory slash commands (/memory, /remember, /init, /recompile,
// /memory-repository, /sleeptime, /reflect, /dream, /search, /facts, /agreements) keep synchronous registration
// but load their handlers from the lazy #omo-memory-commands-runtime sidecar on first use, and memory sync's
// device account (service-auth store and refresh) loads from #omo-device-account-runtime on the first sync
// resolve. On the batch #2 head (e320d31ab1) build-extension.mjs (bun 1.4.3) measures 1,485,607 -> 1,439,434
// bytes (-46,173): -33,386 from the commands sidecar, -12,787 from the device account sidecar.
// Batch #3 (bundle train) adds more cars on top of #10860: measured omo.js on its regen head = 1,456,692 B, so the
// ceiling is that measurement rounded up to the next 5,000 bytes (never below what is measured).
// Batch #4 (bundle train, 9 cars: #10948 #10355 #10358 #10951 #10727 #10730 #10985 #10987 #10715) on top of batch #3:
// dev (dfbeeec9bc) measures 1,457,603 B; the batch #4 regen head measures 1,461,838 B (+4,235) after the canonical
// regen (two clean linux containers, node 24 + bun 1.4.3, byte-identical). Ceiling = that measurement rounded up to
// the next 5,000 bytes (never below what is measured).
// To be reduced for #9915 (LSP slice, #10659): formatter.ts no longer imports the lsp-core root barrel, which
// pulled lsp-core's whole in-process engine into omo.js although Senpi runs LSP only through the packaged daemon.
// Measured in the canonical linux/amd64 container (bun 1.4.3) on three successive dev bases: -82,427, -82,471 and
// -82,481 bytes. Batch #6 measures its regen head and sets the ceiling to that measurement rounded up to the next 5,000 bytes (the lead's standing rule).
// Batch #6 (bundle train, 8 cars incl. #10659's LSP slice) on dev d127625784: dev measures 1,464,171 B; the batch #6
// regen head measures 1,400,487 B (-63,684) after the canonical regen (two clean linux containers, node 24 + bun 1.4.3,
// byte-identical). Ceiling = that measurement rounded up to the next 5,000 bytes (never below what is measured).
// Batch #8 (bundle train, 12 cars: #11111 #11114 #11118 #11115 #11121 #11122 #10533 #10716 #11007 #11086 #10712 #11084)
// on dev 1a62c298d2: dev measures 1,404,729 B; the batch #8 regen head measures 1,406,000 B (+1,271) after the canonical
// regen (two clean linux containers, node 24 + bun 1.4.3, byte-identical). Ceiling = that measurement rounded up to the
// next 5,000 bytes (never below what is measured).
// Batch #10 (bundle train, 4 cars: #11150 #10528 #11161 #11147) on dev bf748ed461: dev measures 1,407,569 B; the
// batch #10 regen head measures 1,419,994 B (+12,425) after the canonical regen (two clean linux containers, node 24 +
// bun 1.4.3, byte-identical). Ceiling = that measurement rounded up to the next 5,000 bytes (never below what is measured).
// Batch #18 measured omo.js at 1,422,712 B with the telemetry lazy chunk; revisit this budget when a trim lands.
// Batch #19 measured omo.js at 1,426,658 B (11 cars); budget = measured + 4 KiB (lead rule). Revisit when a trim lands.
// Raised 1,476,000 -> 1,478,000 for the #13037 wake train (#13458): a fresh build at the W1 head 6dfefeea6c measures
// 1,547,852 B (the committed artifact predates the train); splitting the session wake into the lazy
// #omo-wake-runtime sidecar brings it to 1,476,860 B, so the ceiling covers the measured need with a
// 1,140-byte margin instead of failing it by 860 bytes.
// Train omo-5173 (#13627, 22 members) on dev 71cc3ecf70 (1,481,163 B): the train-top regen measures 1,485,337 B (+4,174);
// budget = measured + 4 KiB (lead rule) = 1,489,433.
// Remerged on dev 050c1879cb (dev ceiling 1,493,600): the regenerated train-top omo.js measures 1,497,747 B;
// budget = measured + 4 KiB (lead rule) = 1,501,843.
// Release train #14077 (senpi 2026.11.15-4, device-service 0.1.40, thread paging/wait/one-field) on dev fe95296518:
// the regenerated train-top omo.js measures 1,505,934 B; budget = measured + 4 KiB (lead rule) = 1,510,030.
// Train omotrain2-20261118 (#14141, 10 thread cars) on dev e79f804ce0 (1,506,330 B): the train-top regen measures
// 1,515,915 B (+9,585; linux/amd64, node 24.22 + bun 1.4.4); budget = measured + 4 KiB (lead rule) = 1,520,011.
// A4 memory-sync train (#14097, 6 members) remerged on dev 9b94b6f3dd: the train-top regen measures 1,522,653 B
// (linux/amd64, node 24.22 + bun 1.4.4); budget = measured + 4 KiB (lead rule) = 1,526,749.
// Thread-sweep train (32 thread members) remerged on dev 5d290d8119 (dev ceiling 1,526,749): the train-top regen
// measures 1,537,619 B (+10,870; linux/amd64, node 24.22 + bun 1.4.4); budget = measured + 4 KiB (lead rule) = 1,541,715.
// Thread train 4 (8 members) on dev abfb5be796 (dev omo.js 1,540,734 B, ceiling 1,541,715): the train-top regen
// measures 1,541,622 B (+888; linux/amd64, node 24.22 + bun 1.4.4); budget = measured + 4 KiB (lead rule) = 1,545,718.
// T1a (#14990) on train 14 77e686892a (omo.js 1,559,562 B, budget 1,561,184): the regen measures 1,561,102 B (+1,540,
// T1a's own, the same as on 4187d8e2dd; linux/amd64, node 24.22 + bun 1.4.4); the budget moves by T1a's own bytes (lead
// ruling for T1a's rows): 1,561,184 + 1,540 = 1,562,724.
// Dual-send native-delivery mark (#15811): the mark itself lives in the OTLP sidecar (omo-telemetry-otlp.js); the
// shared transport wiring and the legacy vocabulary retention (claude-fable-5-5 next to 5-2 in the model lists so
// the collector re-pin stays additive over every id a released client emits, plus the retired skill names the
// pipeline still accepts) measure omo.js +343 B and omo-feedback.js +663 B against a clean same-head dev rebuild,
// omo-telemetry-otlp.js +325 B, with the projection module kept sidecar-only. With isOtlpEvent back on the lean otlp-events module (the split-telemetry audit), this branch's canonical build
// measures 1,581,552 B (the same-head dev base rebuilds to 1,581,209 B; darwin/arm64, bun 1.4.5, re-measured on linux
// by CI); budget = measured + 4 KiB (lead rule) = 1,585,760.
const BUDGET_BYTES = bundleBudget.omoJsBytes

describe("omo-senpi bundle size budget", () => {
  it("#given the built extension #when its byte size is measured #then it stays within the documented byte budget", () => {
    expect(existsSync(builtExtensionPath), `missing built extension at ${builtExtensionPath}`).toBe(true)
    const bytes = statSync(builtExtensionPath).size
    // A trip here means the bundle grew past budget: split, lazy-load, or trim a dependency.
    // Never raise this ceiling to the failing value.
    expect(bytes).toBeLessThanOrEqual(BUDGET_BYTES)
  })
})

// The agent-facing thread SDK runtime (runtime/thread-sdk/sdk.js) bundles the thread core and the root contract, so it
// grows with every thread or contract change; omo train 2026-11-29 train 15 set its ceiling at the measured 439,870 B
// (linux/amd64, node 24.22 + bun 1.4.4; LEAD ruling) so it can no longer grow unseen. Train 17 (2026-11-30) re-measured
// 452,579 B: #15166 +12,490, #15660 +175, #15698 +44 (each LEAD-ruled). Train 18a re-measured 461,334 B: #15280 +5,098,
// #15631 +2,631, #15298 +815, #15717 +241, #14984 +14 (each LEAD-ruled; 44 B under their sum). #15715 (the thread
// core's one receipt protocol, thread/control/receipts.ts and what it reaches) measured 467,742 B, +6,408 (LEAD-ruled).
// A trip here means a per-input
// table and a ruling, never a raise to the failing value.
const builtThreadSdkPath = join(packageRoot, "plugin", "runtime", "thread-sdk", "sdk.js")

describe("omo-senpi thread SDK runtime size budget", () => {
  it("#given the built thread SDK runtime #when its byte size is measured #then it stays within its ceiling", () => {
    expect(existsSync(builtThreadSdkPath), `missing built thread SDK at ${builtThreadSdkPath}`).toBe(true)
    expect(statSync(builtThreadSdkPath).size).toBeLessThanOrEqual(bundleBudget.threadSdkBytes)
  })
})

// The gateway store worker (extensions/gateway-store-worker.mjs) holds every gateway store statement and grows with
// each schema step; #15871 (follow-up turn ids, schema v19) measured it at 125,289 B (+2,297 over its dev base 122,992,
// linux/amd64, bun 1.4.5; LEAD-ruled) and set its first ceiling at that measurement + 2,048 B, so the next growth is
// ruled instead of passing unseen. A trip here means a measured table and a ruling, never a raise to the failing value.
const builtGatewayStoreWorkerPath = join(packageRoot, "plugin", "extensions", "gateway-store-worker.mjs")

describe("omo-senpi gateway store worker size budget", () => {
  it("#given the built gateway store worker #when its byte size is measured #then it stays within its ceiling", () => {
    expect(existsSync(builtGatewayStoreWorkerPath), `missing built worker at ${builtGatewayStoreWorkerPath}`).toBe(true)
    expect(statSync(builtGatewayStoreWorkerPath).size).toBeLessThanOrEqual(bundleBudget.gatewayStoreWorkerBytes)
  })
})

describe("omo-senpi bundle size budget has one source", () => {
  it("#given the two omo.js size checks #when their limits are read #then both come from bundle-budget.json", () => {
    // One number from one source (lead ruling, batch #20): the build-extension check must not carry its own byte literal.
    const buildTest = readFileSync(join(packageRoot, "plugin", "scripts", "build-extension.test.mjs"), "utf8")
    const mainCap = buildTest.match(/expect\(Buffer\.byteLength\(main\)\)\.toBeLessThanOrEqual\(([^)]*)\)/)
    expect(mainCap, "build-extension.test.mjs must cap the main entry").not.toBeNull()
    expect(mainCap?.[1]).toBe("bundleBudget.omoJsBytes")
    expect(buildTest).toContain('from "../../bundle-budget.json"')
    expect(readFileSync(join(packageRoot, "src", "bundle-size.test.ts"), "utf8")).toContain(
      'from "../bundle-budget.json"',
    )
  })
})
