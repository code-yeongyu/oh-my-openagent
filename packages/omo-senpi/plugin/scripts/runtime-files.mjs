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
    // 636,034 with enroll's device-service read (#14365, d7d7b80085): 636,011 -> 636,034, +23 B, measured: the root's
    // readDeviceServiceStatus now runs through device-service-core's one-shot readOnce helper it shares with
    // readDeviceServiceDevices (which the root does not ship); no enroll code reaches the root.
    // 639,665 with devices.enroll declared on the root (#14365): 636,034 -> 639,665, +3,631 B of declaration only (its
    // registry codes, matrix line, call-answers entry, the root member and the enroll loader stub root/enroll-runtime-file.ts
    // on #15610's runtimeFileAccess, the only module the root's static set gains); the enroll body is the enroll row's file
    // (coordinator's ruling on the root pin, declaration bytes only).
    // 639,677 with the account view's device listing shared with enroll (#15572's audits): 639,665 -> 639,677, +12 B,
    // measured: account.devices reads through account/index.ts liveDevices, the one listing reader enroll.js also uses;
    // the revoked read it adds is enroll's alone and stays out of the root.
    // #15572 (devices.enroll, merged to dev outside the train) root +3,666 B accepted post hoc by the LEAD: top 3
    // contract/codes.ts +1,602, root/shipped.ts +1,082, root/enroll-runtime-file.ts +620 (new); the enroll body is lazy
    // in runtime/omo-sdk/enroll.js; no new package.
    // 639,532 at omo train 2026-11-29 train 14, measured at the train head: #15529 (shared home resolver) -145 B;
    // #14937, #15649, #15656 and #15652 add 0 B to the root.
    // 642,053 with T1a (#14990) on train 14 77e686892a (639,532), measured: +2,521 B, the same as on #14937's 4187d8e2dd,
    // LEAD-accepted: T1a's root boundary for threads.resolve and devices.resolve (top 3 per input: root/threads.ts +2,695,
    // root/remote-failures.ts +871 new, contract/principal-matrix/threads.ts +804); the resolution logic ships in threads.js.
    // 644,750 at omo train 2026-11-29 train 15, measured at the train head (each LEAD-ruled per input): #15601 +318 (custody
    // inputs/results +154, codes/code-sources/result +164), #15643 +157 (custody results +139, inputs +18), #14990 +2,521
    // (root/threads.ts +2,695, root/remote-failures.ts +871 new, principal-matrix/threads.ts +804), #15664 +501 (refusals
    // +223, allowlist +278), #15669 +1,721; #15661 and #15678 add 0 B.
    // 644,889 with the thread train #15166 (threads-t1: #14674 #14634 #14673 #14452) on train 15 4fc8468513: +139 B,
    // measured (bun 1.4.4, node v24.22.3), per input (unminified bytesInOutput, sum +149): device-service-core
    // device-service.ts +88 (the request field), thread/contracts/params.ts +78 (new parameter schema fields),
    // remote/codes.ts -29, thread/errors.ts +12 (two registered thread error codes). LEAD r3-approved.
    ceiling: 644_889,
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
    // 288,705 at omo train 2026-11-29 train 14, measured at the train head: +5,364 B #14937 (thread host reachability;
    // top 3: thread/sdk-send.ts +7,201 new, thread/tools/reply-target.ts +889 new, thread/tools/reply-permission.ts +700
    // new, offset by sdk-core/send.ts -750; no newly bundled package; LEAD-accepted) and +65 B #15529 (ruled).
    // 304,263 with T1a (#14990) on train 14 77e686892a (288,705), measured: +15,558 B, the same as on 4187d8e2dd,
    // LEAD-accepted, reached only through threads.* and devices.resolve (top 3 per input, all new: thread/remote/refusal-texts.ts
    // +7,921, thread/address/contract.ts +2,993, thread/address/refusal-texts.ts +2,361).
    // 316,480 with the thread train #15166 on train 15 4fc8468513: +12,217 B, the cars' own thread code behind the lazy
    // boundary, measured (bun 1.4.4, node v24.22.3), per input (unminified bytesInOutput, sum +17,451): control/create.ts
    // +6,775 (incl. the #14673 refusal's disk removal by exact durable id, regular files inside the sessions directory
    // only), reader.ts +2,952, reader-file-window.ts +2,405 (new), omo-native thread-read-cursor.js +2,345 (new),
    // control/operations.ts +1,032, call-budget/call-deadline.ts +804 (abort-aware withinCallBudget, reached through
    // #14937's sdk-send.ts), paged-reader.ts -424, wake/closed-intake.ts +308, remote/refusal-texts.ts +296 (relay.busy_host,
    // #15004's busy-host refusal in #14990's registry), control/close-located.ts +202, tools/read-ops.ts +140,
    // lazy-live-surface.ts +126, control/local-session-host.ts +120, sdk-core/reads.ts +85, contracts/params.ts +78,
    // control/local-control.ts +78, control/close-ladder.ts +42, tools/extension-tools.ts +36, gateway/engine.ts +18,
    // senpi-task rpc-host/socket-auth.ts +15 (a bundler rename; source unchanged), errors.ts +12, sdk-core/controls.ts
    // +6; no newly bundled package. LEAD r3-approved.
    ceiling: 316_480,
    staticSet: "omo-sdk-threads-static-modules.json",
    packages: ["typebox"],
  },
  {
    name: "enroll",
    entry: "src/components/omo-sdk/enroll/runtime-entry.ts",
    output: "runtime/omo-sdk/enroll.js",
    specifier: "#omo-sdk-enroll-runtime",
    lazy: true,
    // 275,562 at its introduction (#14365): enrollDevice, defaultEnrollPorts and the ssh adapter, with the account and
    // device-service reads they make; the car that introduces a file sets its pin.
    // 276,505 with #15572's audits satisfied: 275,562 -> 276,505, +943 B, measured: the ssh adapter spawns through
    // node:child_process with windowsHide (no Bun.spawn), and the device reads go through the account view
    // (account/index.ts, which brings account/sign-in.ts) instead of importing the account service's listing.
    // 276,565 at omo train 2026-11-29 train 14, measured at the train head: +60 B net = +95 B #15529 (its shared home
    // resolver, utils/src/home-directory.ts +182 new, device-service-core/src/state-dir.ts -25, pre-minify; ruled) and
    // -35 B from the train commit that moves enroll/default-ports.ts off os.homedir onto userHomeDir().
    // 276,614 with the thread train #15166 on train 15 4fc8468513: +49 B, measured; the one input is device-service-core
    // device-service.ts +88 unminified (the request field the root row also carries). LEAD r3-approved.
    ceiling: 276_614,
    staticSet: "omo-sdk-enroll-static-modules.json",
    packages: ["zod"],
  },
]

export const runtimeArtifactPaths = (table = SDK_RUNTIME_FILES) => table.map((row) => join(...row.output.split("/")))

// The plugin manifest whose import map resolves every row's specifier: the installer requires it like the files, because
// without it bun resolves a specifier through a manifest above the package (security review 6075906719, L3).
export const RUNTIME_IMPORT_MAP = "package.json"

/** Every row's output under one plugin output root, by row name. */
export const sdkRuntimeOutputPaths = (root, table = SDK_RUNTIME_FILES) =>
  Object.fromEntries(table.map((row) => [row.name, join(root, ...row.output.split("/"))]))
