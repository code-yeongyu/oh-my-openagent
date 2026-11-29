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
    // 795,388 with the generic runtime-file loader (root/runtime-file.ts; the SDK owner's ruling of 2026-11-29: one
    // standalone pure move before any row, its shape first written in 66ed6f5918): +63 B, measured with bun 1.4.4 and node
    // 24.22.0 against 795,325 at dev 3ad0cc3b03. The cost is the boundary made generic once: the call site's two row strings
    // ("threads", "thread") and the parameters the move turns from literals into arguments; each lazy row that follows uses
    // it instead of copying the boundary.
    // 747,818 with #15298's config reads as the lazy "config" row (runtime/omo-sdk/config.js) on that loader, measured
    // with bun 1.4.4 and node 24.22.0 against 795,388 at #15610 31080e9837: -47,570 B. Per input, in bytes of the built
    // output: the root keeps a config namespace shell, +2,784 B (root/config.ts +1,256, root/config-runtime-file.ts +572,
    // assembly.ts +381, root/shipped.ts +320, config/files.ts +253, root/thread-runtime-file.ts +2), and #15298's call-table
    // entries, input checks and codes, +1,015 B (contract/inputs/host.ts +460, contract/codes.ts +232, contract/calls/
    // host.ts +140, contract/principal-matrix/host.ts +107, contract/call-answers.ts +76). The config core leaves with the
    // omo-config-core loader and schema (-63,813 B), jsonc-parser (-18,034 B), zod's schema use (-294 B) and
    // config/index.ts (-473 B), so the root no longer inlines jsonc-parser; the per-input sum is not the file's, the
    // bundle's shared code making up the rest. threads.js unchanged at 277,474.
    ceiling: 747_818,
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
    ceiling: 277_474,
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
    ceiling: 265_333,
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
