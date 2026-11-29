import { join } from "node:path"

// The SDK root's runtime files (slice P1c, #15031), one row each. The build, its externals, the build stamp, the freshness
// check, the installer's required list, the byte ceilings and the kept-list checks all read this table, so a lazily
// loaded file is one row here and nowhere else by hand. `entry` is relative to the omo-senpi package, `output` to the
// plugin root; `specifier` is the import-map name both manifests map (the source package to the entry, the shipped plugin
// to the output). `lazy` marks a file the root loads on first use. `ceiling` is the file's byte budget, measured with bun
// 1.4.4 and node 24.22.0 on a frozen install; `staticSet` names its committed kept-module list in plugin/scripts;
// `packages` is the exact set of node packages the file inlines, by name, so an import that widens it fails naming it.
export const SDK_RUNTIME_FILES = [
  {
    name: "root",
    entry: "src/extension/omo-sdk.ts",
    output: "runtime/omo-sdk/sdk.js",
    specifier: "#omo-sdk",
    lazy: false,
    // 785,413 at the merge of car 2 (#15033, 9455617d21) and P1b's merge head 699c480398 (+172,859 B base-brought:
    // train 14's devices.list imports the remote client statically, and revision 22's matrix lines and held cells;
    // P1c's own code is unchanged; ruling (a): base bytes move the pin in the merge commit only).
    // 794,274 at the merge of car 2 2a0426b10e (#15033 on P1b ad734f9a90 and train 1 of 2026-11-29, 9277ee71a0), measured:
    // +8,861 B base-brought: #15215's state-dir rule (root/shipped.ts, assembly.ts), P1b's root principal check, #15033's
    // held cells and matrix lines (root/held-allows.ts, root/authority.ts, principal-matrix/*), and the facade's ledger
    // controls (handOver, setMetadata) on the root's one core path; ruling (a).
    // 794,278 at the merge of dev fa4727c923 (P1b and car 2 merged; dev's single-file pin 918,528): +4 B dev-brought. The
    // split keeps the root 124,250 B under dev's pin for its cold import (omo#15190); thread code stays in threads.js.
    // 794,292 at the merge of dev 87a2bb899b: +14 B base-brought, all of it one input, omo-config-core schema/task.ts
    // (#15558's "intent" prewarm value; the same +14 B moved dev's single-file pin 918,528 -> 918,542); P1c's own inputs
    // are unchanged (per-input metafile diff); threads.js unchanged at 277,474. Ruling (a).
    // 795,325 at the merge of dev 99832df216: +1,033 B base-brought, all #15571's Windows SID principal (per input,
    // unminified: process-account.ts +1,312, contract/principal.ts +183, root-principal.ts +87, thread-assembly.ts +6,
    // remote/sessions.ts -18); #15494 adds 0 B to the root; P1c's own inputs and threads.js (277,474) unchanged. Ruling (a).
    // 795,843 at #15242's freeze on dev 3ad0cc3b03 (P1c merged): +518 B, a NAMED exception (STATIC_SINCE_TRAIN_14):
    // decode bytes on the static devices.list -> remote send edge (STATIC_SINCE_TRAIN_14, #15190/#15576); removed by the #15576 PR
    // (per input: thread/gateway/adapter.ts +302, thread/remote/relay-transport.ts +293, remote/sessions.ts +39).
    // 797,248 at omo train 2026-11-29 train 10 (dev 9b4e570ea4 + #15242 #15559 #15216), measured at the train head:
    // +14 B #15559 (sync.status / sync.disable: contract/codes.ts +7, root/members.ts +7; ruled by the SDK owner) and
    // +1,418 B #15216 (retired sessions: code table 716 B + relay transport 966 B, per its PR's table; ruled (a));
    // combined 27 B under the sum of the two because shared minified identifiers fold.
    // 797,376 after #15614 (enabled_skills: omo-config-core schema/config.ts + loader/disabled-skills.ts on the root's
    // config path), measured at dev 83940424ec: +128 B; ruled by the r3 LEAD while the SDK owner was unavailable.
    // 798,882 at omo train 2026-11-29 train 12 (dev 06f2aaea17 + #15610 #15570 #15596), each input ruled by the SDK owner:
    // #15610 +63 B (generic runtime-file loader), #15570 +662 B (sync.ownership.list/setAside: call table +345, codes
    // +149, matrix +168), #15596 +781 B (sync.ownership.use: call table +207, codes +149, matrix +427); measured at the
    // train head 798,886 (+4 B over the sum: minifier identifier folding across the three inputs).
    // 636,011 at omo train 2026-11-29 train 13, measured at the train head: #15609 (devices.list reaches only device
    // listing, not the remote send path; Fixes #15576) takes the remote send path out of the root (-162,875 B incl. the
    // #15242 STATIC_SINCE_TRAIN_14 exception bytes); #15170 adds 0 B to the root; ratcheted down to the measurement.
    // 588,313 with #15298's config reads as the lazy "config" row (runtime/omo-sdk/config.js) on #15610's loader, measured
    // with bun 1.4.4 and node 24.22.0 against 636,011 at dev df2304a98f: -47,698 B. The root keeps a config namespace
    // shell (root/config.ts, root/config-runtime-file.ts, assembly.ts, root/shipped.ts, config/files.ts) and #15298's
    // call-table entries, input checks and codes; the config core leaves with the omo-config-core loader and schema,
    // jsonc-parser and zod's schema use (per input at #15610 31080e9837: shell +2,784 B, contract +1,015 B, config core
    // -82,614 B; ruled by the SDK owner, 2026-11-29). threads.js and config.js are their own rows.
    ceiling: 588_313,
    staticSet: "omo-sdk-static-modules.json",
    packages: ["typebox", "zod"],
  },
  {
    name: "threads",
    entry: "src/components/thread/sdk-core/runtime-entry.ts",
    output: "runtime/omo-sdk/threads.js",
    specifier: "#omo-sdk-threads-runtime",
    lazy: true,
    // 246,735 with the thread client's refusal text reading 'omo installation' (thread/sdk-core/failures.ts +5 B,
    // base-brought through P1b's merge head; ruling (a)).
    // 277,449 at the merge of car 2 2a0426b10e (train 1 of 2026-11-29 through P1b ad734f9a90), measured: +30,714 B
    // base-brought: the thread cars (#15221 row 25) add the ledger hand-over and metadata operations (thread/control/
    // ledger-ops.ts, ledger-change.ts, remote/far-request.ts), the opener parentage of list/read (tools/parentage.ts), the
    // row and read liveness (tools/row-liveness.ts, read-liveness.ts, remote/listing-liveness.ts, session-error.ts) and
    // their sdk-core members (reads.ts children_of, controls.ts handOver/setMetadata); ruling (a).
    // 277,474 at the merge of dev fa4727c923: +25 B dev-brought, senpi-task runners/rpc-host/socket-transport.ts (dev's
    // RPC session attach), reached only through threads.*, so behind the lazy boundary; ruling (a).
    // 278,004 at #15242's freeze on dev 3ad0cc3b03 (P1c merged): +530 B core, the engine-turn cap a held delivery names
    // (per input: thread/control/create.ts +515, thread/gateway/result.ts +131), behind the lazy boundary.
    // 281,894 at omo train 2026-11-29 train 10, measured at the train head: +3,890 B #15216 (retired-session close,
    // holder port and retirement-here.ts; thread code behind the lazy boundary).
    // 282,854 at omo train 2026-11-29 train 11, measured at the train head: +960 B #15076 (thread/contracts/parse.ts
    // unknown-field refusal text for the 11 thread_* declarations; ruled by the SDK owner), behind the lazy boundary.
    // 283,276 at #15170 on #15609 b65f97dfdf, measured: +422 B, thread/remote/outcome.ts (the lost-answer class and
    // its refusal text, #15093); relay-transport.ts is in neither SDK file and the root is unchanged. Ruled by the SDK owner.
    ceiling: 283_276,
    staticSet: "omo-sdk-threads-static-modules.json",
    packages: ["typebox"],
  },
  {
    name: "config",
    entry: "src/components/omo-sdk/config/runtime-entry.ts",
    output: "runtime/omo-sdk/config.js",
    specifier: "#omo-sdk-config-runtime",
    lazy: true,
    // 265,333 at its first build (#15298 on #15610 31080e9837), measured with bun 1.4.4 and node 24.22.0: the config core
    // (config.status, explain, check and modelSwaps) with the omo-config-core loader and schema, model-core's routing and
    // catalog reads, senpi-task's category and agent model chains, jsonc-parser and zod.
    // 265,478 on dev 3b4d876693 (bun 1.4.4, node 24.22.0): +145 B over the first build, from dev's newer versions of the
    // row's own modules (omo-config-core loader and schema); the kept-module list is unchanged.
    ceiling: 265_478,
    staticSet: "omo-sdk-config-static-modules.json",
    packages: ["jsonc-parser", "zod"],
  },
]

export const runtimeArtifactPaths = (table = SDK_RUNTIME_FILES) => table.map((row) => join(...row.output.split("/")))

// The plugin manifest whose import map resolves every row's specifier: the installer requires it like the files, because
// without it bun resolves a specifier through a manifest above the package (security review 6075906719, L3).
export const RUNTIME_IMPORT_MAP = "package.json"

/** Every row's output under one plugin output root, by row name. */
export const sdkRuntimeOutputPaths = (root, table = SDK_RUNTIME_FILES) =>
  Object.fromEntries(table.map((row) => [row.name, join(root, ...row.output.split("/"))]))
