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
    // 767,056 with #14937 on dev 6d077c9b32 (train 10), measured: -29,502 B. The remote client takes its relay transport as a dep
    // (RemoteClientDeps.relayTransport) that every client that sends injects; the root's devices.* client injects none and
    // takes the session factory from remote/factories.ts, not the barrel, so relay-transport.ts with #14937's holder lookup
    // (find-session.ts, reopen-parked.ts), receipt.ts and the gateway envelope helpers leave the root. #14937's own send
    // code (thread/sdk-send.ts) is in threads.js.
    // 768,050 with C1b (#14984) merged onto dev 83940424ec + #14937 0a1d8647aa: the base tree builds 767,874 (dev 767,746 +
    // #14937's own +128 B); C1b adds +176 B, all eager root code (approved by LEAD 01a21203), per input (metafile
    // bytesInOutput): omo-sdk/assembly.ts +62, root/shipped.ts +66, config/index.ts +66 (config.status's injected file-system
    // port, threaded through the root's assembly), contract/codes.ts +14 (internal_error names the diagnostics namespace).
    ceiling: 768_050,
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
    // 282,617 with #14937 on dev 6d077c9b32 (train 10), measured: +5,364 B, all #14937's: sdk-core/send.ts routes through the agent's
    // shared send operation (thread/sdk-send.ts: one locate with the reply-route reads), reached only through threads.send;
    // +221 B of it since the dev merge is #15216's retired-thread refusal moving into that shared send (sdk-send.ts
    // 6,836 -> 7,201 B pre-minify), so threads.send refuses a retired thread as the agent tool does.
    // 288,218 on dev 83940424ec + #14937 0a1d8647aa, measured: train 11's 282,854 + #14937's +5,364 B, base-brought; C1b adds 0 B here.
    ceiling: 288_218,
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
