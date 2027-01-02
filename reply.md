# Fix for HAZ-354 - Wake Carrier Release Bug

## Problem

The wake carrier was not properly handling sessions with only `unattended` holds. When a session was held with only `unattended` kind (from a host restart), the carrier would:
1. In `evaluateNow`: Call `store.woken.end(fence)` which deletes the woken row, then the function falls through incorrectly
2. In `finishOpening`: Call `store.woken.end(fence)` which deletes the row, then `setState` gets `lost_lease`

This caused `carrier.wake("s1")` to return `{ kind: "held" }` instead of `{ kind: "open" }` when there's a queued delivery from another device.

## Fix

### 1. `evaluateNow` non-blocking branch (lines 255-268)

**Before:**
```typescript
if (view.held) {
  // A hold that the engine releases when a delivery is admitted (unattended, closing, host-drain) does not block wake.
  // If another hold kind exists, refuse with held.
  if (holdKindsBlockWake(view.holdKinds)) {
    await quietRelease(entry)
    await recordHeld(durableId, renewed.row.session_file, view)
    await store.woken.end(fence)
    forget(entry)
    return { kind: "held" }
  }
  // Non-blocking hold: end the row and let the next wake open the session.
  // The hold stays in the engine until a delivery runs and releases it.
  await store.woken.end(fence)  // BUG: deletes the row, then falls through incorrectly
}
```

**After:**
```typescript
if (view.held) {
  // A hold that the engine releases when a delivery is admitted (unattended, closing, host-drain) does not block wake.
  // If another hold kind exists, refuse with held.
  if (holdKindsBlockWake(view.holdKinds)) {
    await quietRelease(entry)
    await recordHeld(durableId, renewed.row.session_file, view)
    await store.woken.end(fence)
    forget(entry)
    return { kind: "held" }
  }
  // Non-blocking hold: the hold stays in the engine until a delivery runs and releases it.
  // Don't end the fence - let the code fall through to clear sessionWait, countWake, setState "open", wake.
}
```
