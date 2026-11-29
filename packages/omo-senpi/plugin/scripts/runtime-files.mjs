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
    // 634,377 at the merge of dev 92dd135163 (-162,871 B against dev's 797,248) with devices.list on the remote client's
    // connection alone (#15576): no root call needs the cross-device send path at import. A thread call loads threads.js
    // first and cross-device delivery runs only from a thread call, so the root keeps no components/thread/remote/ module
    // (relay-transport.ts, remote/sessions.ts, the thread control and contracts they reach) and only the registered codes
    // (remote/codes.ts, thread/errors.ts). The two named exceptions dev carried on that devices.list -> remote send edge
    // leave the root with it (per-input root bytes, measured at each train-10 merge and at this head): #15242's 518 B
    // (thread/gateway/adapter.ts +302, thread/remote/relay-transport.ts +293, remote/sessions.ts +39) and #15216's 966 B
    // (thread/remote/relay-transport.ts +155, thread/retired-failure.ts 811); all four inputs keep 0 B in the root here.
    // threads.js unchanged at 281,894.
    // 634,505 at the merge of dev c4a0f8f398 (dev's root 797,248 -> 634,505, -162,743 B): +128 B base-brought, #15614's
    // enabled_skills (omo-config-core schema/config.ts, loader/disabled-skills.ts, the only root inputs dev changed since
    // 92dd135163); the kept list is unchanged and threads.js stays at dev's 282,854. Ruling (a).
    ceiling: 634_505,
    staticSet: "omo-sdk-static-modules.json",
    packages: ["jsonc-parser", "typebox", "zod"],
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
]

export const runtimeArtifactPaths = (table = SDK_RUNTIME_FILES) => table.map((row) => join(...row.output.split("/")))

// The plugin manifest whose import map resolves every row's specifier: the installer requires it like the files, because
// without it bun resolves a specifier through a manifest above the package (security review 6075906719, L3).
export const RUNTIME_IMPORT_MAP = "package.json"

/** Every row's output under one plugin output root, by row name. */
export const sdkRuntimeOutputPaths = (root, table = SDK_RUNTIME_FILES) =>
  Object.fromEntries(table.map((row) => [row.name, join(root, ...row.output.split("/"))]))
