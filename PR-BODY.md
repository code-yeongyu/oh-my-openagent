# PR Title: fix(HAZ-381): make install-cancellation test wait for spawn instead of one setImmediate

## Problem
The test `packages/omo-native/test/install-cancellation.test.ts` (`"install.update ends on a stop before and while the package manager runs"`) expects `spawns` to be `["npm"]` and gets `[]` when run alone (39/40 runs fail). The test starts `update()` and waits only one `setImmediate` before asserting.

## Fix
Replaced the single-tick `await settled()` with a deterministic wait `await awaitSpawned(spawns)` that polls until the fake spawn has been registered at least once, with a 2-second timeout bound.

## Verification
- `bun test ./packages/omo-native/test/install-cancellation.test.ts` passes 11/11 when run alone in a loop
- The full package test suite still passes (install-calls.test.ts: 20/20)
