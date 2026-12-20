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
    // 644,904 with the device service client's endpoints() and unregisterEndpoints() (#15666): 644,750 -> 644,904, +154 B,
    // measured: the two members of connectDeviceService's object, which the root inlines through device-service-core.
    // 647,413 at omo train 2026-11-30 train 17 (train 15 re-landed + #15731 #15166 #15660 #15666 #15698), measured at the train head: train-15 644,750 + #15166 139 + #15666 154 + #15698 2,370 (each LEAD-ruled per input)
    // 604,061 at omo train 2026-11-30 train 18a, measured: train 17 647,413 + #15298 -47,762 + #14984 +176 + #15631 +3,719 + #15280 +607 + the account exit surfaces (each LEAD-ruled); 79 B under the ruled sum
    // 606,600 at omo train 2026-11-30 train 18b: 604,061 + #15737 +57 (shared-assembly callback) +133 (build-stamp path ace66c8625) + #15762 grant client +2,205 + #15691 +201 (each LEAD-ruled); measured
    // 609,323 with #15449 on train 18b (8a819db78a), measured with bun 1.4.4 and node 24.22.0: +2,723 B, #15449's config
    // namespace shell (config.edit and config.revert call-table entries, input checks, refusal codes, the config-write
    // matrix line and call answers); edit and revert run in the config runtime row, so their code adds nothing here.
    // 621,889 at omo train 2026-11-30 train 20, measured: 609,323 + A1 stack +8,443 (A1b +6,112, A1c +1,360, (C) +177, A1d +794) + #15805 -16 + #15702 +3,391 + #15709 +748 (LEAD-approved)
    // 622,526 with #15819 (git started by absolute path; the resolver rides every runtime that embeds memory git): +637 (LEAD-approved)
    // 623,485 at omo train 2026-11-30 train 21: 622,526 + #15729 +585 + #15189 +162 + #15816 +212 (LEAD-approved)
    // 623,743 at omo train 2026-11-30 train 22 (measured; #15741, #15880, #15834 as LEAD-approved)
    // 623,799 at #15919 standalone (measured; the qwen3.8-max chain entry, +56)
    // 625,412 dev-brought since 4dd5a371 (5.1.91's source), measured at dev 3436c16724 by building at each merge: #14692 +4, #14785 +9, #14701 +272, #16086 +415, #16090 (#15073) +913; the other merges add 0 B
    // 626,138 with #15212 (#15881), measured at its merge of dev f987b61ff3 (625,412): +726, sync.recover's principal-matrix
    // row and recovery membership reads on the root's sync path
    ceiling: 626_138,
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
    // 288,705 at omo train 2026-11-29 train 14, measured at the train head: +5,364 B #14937 (thread host reachability;
    // top 3: thread/sdk-send.ts +7,201 new, thread/tools/reply-target.ts +889 new, thread/tools/reply-permission.ts +700
    // new, offset by sdk-core/send.ts -750; no newly bundled package; LEAD-accepted) and +65 B #15529 (ruled).
    // 304,263 with T1a (#14990) on train 14 77e686892a (288,705), measured: +15,558 B, the same as on 4187d8e2dd,
    // LEAD-accepted, reached only through threads.* and devices.resolve (top 3 per input, all new: thread/remote/refusal-texts.ts
    // +7,921, thread/address/contract.ts +2,993, thread/address/refusal-texts.ts +2,361).
    // 316,699 at train 17: train-15 304,263 + #15166 12,217 + #15660 175 + #15698 44 (each LEAD-ruled)
    // 320,959 at train 18a: train 17 316,699 + #15280 +4,023 + #15717 +241 (LEAD-ruled; 4 B minifier difference)
    // 327,291 with #15715 on dev b8b7f0d202 (320,959), measured: +6,332 B, the one receipt protocol the SDK controls now
    // admit through, behind the lazy boundary (per input, pre-minify: thread/control/receipts.ts +5,618 new,
    // thread/tools/thread-row.ts +2,129, thread/gateway/hash-args.ts +498 new, sdk-core/controls.ts +389); LEAD-ruled.
    // 332,121 at train 18b: dev's 327,291 (with #15715) + #15691 +4,830 (LEAD-ruled); measured, exact
    // 333,504 at omo train 2026-11-30 train 19, measured = ruled exactly: 332,121 + #15735 +1,173 + #14490 +1,308 + #15786 -89 + #15519 -1,009 (each LEAD-ruled)
    // 333,579 at train 20: 333,504 + #15805 +72 + 3 B (LEAD-approved)
    // 335,935 at train 21: 333,579 + #15189 +2,356 (kept list + thread/tools/backlog-ops.ts) (LEAD-approved)
    // 337,129 at train 22 (measured; #15880's sign_in_required relabel reaches the thread runtime, LEAD-approved)
    // 344,092 dev-brought since 4dd5a371 (5.1.91's source), measured at dev 3436c16724 by building at each merge: #16082 +226, #16087 +88, #16086 +1,461, #16080 +478, #16089 +956, #16085 +461,
    // #16090 (#15073) +3,205, #16079 +88; the other merges add 0 B
    // 344,342 with #16109 (measured by CI with bun 1.4.4 and node 24.22.0): +250 B, thread/workspace-root.ts (the process-wide
    // git-root cache that replaces a per-call memo; thread_list spawns no git for all_scope, #16107).
    // 344,405 with #16056 (measured after merging dev 35c279d6de, bun 1.4.5): +63 B, a thread closed for good lists as retired.
    ceiling: 344_405,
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
    // 265,591 at the merge of dev 41cf99f0b7 (train 15; bun 1.4.4, node 24.22.0): +113 B dev-brought through the row's
    // shared modules (omo-config-core, senpi-task model chains); the config core itself is unchanged.
    // 265,571 at train 18a: #15298's measured config row
    // 265,613 at train 18b: 265,571 + 42 B from the merged stack (LEAD-ruled at train 17)
    // 311,044 with #15449's config.edit and config.revert on train 18b (8a819db78a), measured with bun 1.4.4 and node
    // 24.22.0: +45,431 B, the edit and revert code (config/edit*.ts, revert.ts), the production file-system port's writes
    // (config/files.ts, which leaves the root), omo-config-core's writer and jsonc-parser's edit and format, and
    // proper-lockfile for the engine settings lock (with graceful-fs, retry and signal-exit).
    // 319,781 at train 22 (measured; #15853 owner-only config records, #15849 junction refusal, LEAD-approved)
    // 319,823 at #15919 standalone (measured; +42)
    // 321,460 at #16242 (measured with bun 1.4.5; +1,637): senpi-task's category gate and model chain follow model
    // families, which keeps model-core's model-family-matchers.ts in the row (#16240)
    ceiling: 321_460,
    staticSet: "omo-sdk-config-static-modules.json",
    packages: ["graceful-fs", "jsonc-parser", "proper-lockfile", "retry", "signal-exit", "zod"],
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
    // 276,719 with the device service client's endpoints() and unregisterEndpoints() (#15666): 276,565 -> 276,719, +154 B,
    // measured: the same two members, which the enroll body inlines through device-service-core.
    // 276,768 at train 17: train-15 276,565 + #15666 154 + #15166 49 (each LEAD-ruled)
    // 290,697 at train 18a: train 17 276,768 + #15631 +13,578 (LEAD-ruled) + 351 B from #15631's later commits (to the LEAD)
    // 294,236 at train 18b: 290,697 + #15762 +3,539 (LEAD-ruled)
    // 294,437 at train 20, measured = ruled: 294,236 + #14996 -105 + #15560 +30 + #15702 +180 + #15709 +96 (LEAD-approved)
    // 295,036 with #15819 (git started by absolute path; the resolver rides every runtime that embeds memory git): +599 (LEAD-approved)
    // 295,248 at train 21: 295,036 + #15816 +212 (LEAD-approved)
    // 295,420 at train 22 (measured; #15834, #15880, LEAD-approved)
    // 295,476 at #15919 standalone (measured; +56)
    // 295,501 dev-brought since 4dd5a371 (5.1.91's source), measured at dev 3436c16724 by building at each merge: #14701 +27 (enroll was 295,474 measured under the 295,476 ceiling)
    ceiling: 295_501,
    staticSet: "omo-sdk-enroll-static-modules.json",
    packages: ["zod"],
  },
  {
    name: "topics",
    entry: "src/components/omo-sdk/topics/runtime-entry.ts",
    output: "runtime/omo-sdk/topics.js",
    specifier: "#omo-sdk-topics-runtime",
    lazy: true,
    // 98,040 at its introduction (#16192, measured with bun 1.4.4 on dev a0317eff; LEAD-approved lazy file): the application-topic core on its own device-service connection, which
    // the root loads on the first deviceService.topics call; the car that introduces a file sets its pin.
    ceiling: 98_040,
    staticSet: "omo-sdk-topics-static-modules.json",
    packages: [],
  },
  {
    name: "account",
    entry: "src/components/omo-sdk/account/runtime-entry.ts",
    output: "runtime/omo-sdk/account.js",
    specifier: "#omo-sdk-account-runtime",
    lazy: true,
    // 345,502 at its introduction (design amendment 36, slice A1b #14996), measured on t17 589691637f: the account calls'
    // bodies over the account core (account-members.ts), whoami's body, the custody log (lock, recovery, process scope,
    // recovery clock), B4's behaviour-change table and the keychain store switch; the car that introduces a file sets its
    // pin. Its only node package is zod; the rest is the account core and the account view it shares with the root.
    // 345,754 on t17 f67b70b8af: +252 B base-brought, all contract/codes.ts (the code registry t17 grew, 12,134 -> 12,386).
    // 345,718 with A1b's account show reading home through the shared resolver (account-core calls/show.ts, -36 B).
    // 346,670 on #15737's car 2e12b7c8be: +952 B, all #15762-brought (contract/codes.ts +1,041); A1b net -112.
    // 335,753 with the review fixes on 7ec85ea539 (-10,917 B): the file no longer carries a default loader that imported
    // itself, so its modules are no longer wrapped for lazy init; account.show gains background-setup.ts (+1,570).
    // 342,665 at train 20: A1b 335,753 + A1c +328 + (C) +54 + A1d +4,237 + #15449 +1,363 (code registry) + #15702 +182 + #15709 +748 (LEAD-approved per-step build)
    // 343,266 with #15819 (git started by absolute path; the resolver rides every runtime that embeds memory git): +601
    // 343,478 at train 21: 343,266 + #15816 +212 (LEAD-approved)
    // 344,244 at train 22 (measured; #15872 +659, #15880 +59, LEAD-approved)
    // 344,289 with #14939's not_applied thread code (code registry, +59 on dev 344,230; measured, LEAD-approved)
    // 344,307 with #15871's threads.retract call registration (code registry, +18 on 344,289; measured, LEAD-approved)
    ceiling: 344_307,
    staticSet: "omo-sdk-account-static-modules.json",
    packages: ["zod"],
  },
  {
    name: "custody",
    entry: "src/components/omo-sdk/custody/runtime-entry.ts",
    output: "runtime/omo-sdk/custody.js",
    specifier: "#omo-sdk-custody-runtime",
    lazy: true,
    // 51,459 at its introduction (A1d #15551, on A1b 216197bb03): account.credentials.handOver's body with the terminal
    // check it runs (security design 5.2), loaded only after the root's boundary admits the principal. Largest inputs:
    // memory-core's BIP-39 wordlist 13,397 (through the shared terminal reader), codes.ts 12,350, the terminal check.
    // 52,500 on A1c's train-19 car edd31e0097: +1,041 B, all in codes.ts (#15762's grant codes, 12,350 -> 13,391); LEAD-ruled.
    // 52,592 with the review fixes on #15803 18514c75cf: +86 account-core calls/hand-over.ts (the ok record after delivery),
    // +54 codes.ts (#15803's codes), -18 custody/hand-over.ts (the terminal opened after admission); LEAD-ruled.
    // 53,955 at train 20: 52,592 + #15449's code registry +1,363 (LEAD-approved)
    // 54,548 with #15819 (git started by absolute path; the resolver rides every runtime that embeds memory git): +593
    // 54,572 dev-brought since 4dd5a371 (5.1.91's source), measured at dev 3436c16724 by building at each merge: #14701 +24
    ceiling: 54_572,
    staticSet: "omo-sdk-custody-static-modules.json",
    packages: [],
  },
  {
    name: "signIn",
    entry: "src/components/omo-sdk/account/sign-in-runtime-entry.ts",
    output: "runtime/omo-sdk/sign-in.js",
    specifier: "#omo-sdk-sign-in-runtime",
    lazy: true,
    // 450,102 at its introduction (ruling C, stacked on A1c edd31e0097), measured with bun 1.4.4 and node 24.22.0: the
    // launcher's in-process sign-in (omo-native account-cli.ts signInInLauncher) with the account core's sign-in, device
    // flow and loopback, the device-service handoff and the remote setup after sign-in, moved out of omo-ai/sdk; the car
    // that introduces a file sets its pin.
    // 454,060 at train 20: 450,115 (450,102 + 13 B train-19 thread inputs) + #15805 -26 + #15702 +3,223 + #15709 +748 (LEAD-approved; the credential lock and owed revokes live in this runtime)
    // 454,620 with #15819 (git started by absolute path; the resolver rides every runtime that embeds memory git): +560
    // 454,766 at train 22 (measured; #15834, #15872, #15880, LEAD-approved)
    // 456,347 dev-brought since 4dd5a371 (5.1.91's source), measured at dev 3436c16724 by building at each merge: #14701 +24, #16086 +412, #16090 (#15073) +1,178 (signIn was 454,733 under the 454,766 ceiling)
    ceiling: 456_347,
    staticSet: "omo-sdk-sign-in-static-modules.json",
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

// The chunks the runtime files share (#15857): one bun --splitting build emits what two or more files use once, and each
// file imports its chunks by a static relative import. A chunk is named for the bundler's content hash and the build
// stamp, so a chunk of another build never has a name this build's files import. `ceiling` is the bytes of all chunks
// together, `staticSet` the modules they keep. The list of a build's chunks is its stamp.json's `chunks`.
export const SDK_RUNTIME_CHUNKS = {
  name: "chunks",
  // 742,115 measured at this change's build (bun 1.4.4): the 32 chunks of the split build of dev's seven files.
  // 744,841 with #16547 (#15901), measured: dev fbb8d90f01's 32 chunks at 741,197 -> 742,793 (+1,596: the in-use reading
  // and engine-state reader the threads and signIn files share) + 2 KB margin; bun 1.4.5
  // 748,303 with #16991, measured (bun 1.4.4): dev f4fa2f855c's committed chunks at 744,790 -> 746,255 (+1,465: the
  // refused-delete store error and the exit-11 projection the account files share) + 2 KB margin.
  // 751,753 with #17136 (#13858), measured (bun 1.4.5): dev 8f14ca70ae's committed chunks at 748,098 -> 749,705
  // (+1,607: held_by_device_service code and Session.forgetUncertainLocal shared by account & signIn) + 2 KB margin.
  // 755,795 with #17285, measured (bun 1.4.4): the local-api re-vendor at relayd dbc3ff78 takes the chunks to 753,747
  // (approval-families, validate-hand-link-approvals and vocabulary-listing shared by every runtime file) + 2 KB margin.
  // 758,414 with #17316 (#17315), measured (bun 1.4.4): dev a05a5fbfb1's chunks with this change at 756,414 (+619: the
  // unreadable-store state and its refusal sentence the account and signIn files share) + 2 KB margin.
  ceiling: 758_414,
  staticSet: "omo-sdk-chunks-static-modules.json",
}

export const SDK_RUNTIME_CHUNK_FILE = /^chunk-[a-z0-9]+-[A-Za-z0-9_-]{16}\.js$/

/** The stamp file beside the runtime files, relative to the plugin root. */
export const SDK_RUNTIME_STAMP = join("runtime", "omo-sdk", "stamp.json")

/**
 * The chunk files a build's stamp.json lists, relative to the plugin root and joined with `pathJoin` (`path.win32.join`
 * on Windows). A name that is not a chunk name is refused: the list names files beside the runtime files, never a path.
 */
export function sdkRuntimeChunkPaths(stampText, pathJoin = join) {
  const { chunks } = JSON.parse(stampText)
  if (!Array.isArray(chunks)) throw new Error("stamp.json lists no chunks")
  return chunks.map((name) => {
    if (typeof name !== "string" || !SDK_RUNTIME_CHUNK_FILE.test(name))
      throw new Error(`stamp.json names ${String(name)}`)
    return pathJoin("runtime", "omo-sdk", name)
  })
}
