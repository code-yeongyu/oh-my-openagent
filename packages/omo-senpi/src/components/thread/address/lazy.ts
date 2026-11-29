import type { resolveTypedAddress as ResolveTypedAddress } from "./typed-address"
import type { resolve as Resolve } from "./contract"
import type { resolveTypedDevice as ResolveTypedDevice } from "./device"

// omo.js has a few hundred bytes of budget left: the resolver ships in the thread client sidecar, which every thread
// operation already loads, and this file is all of it the entry bundle carries (the lazy-ops.ts pattern).
export const resolve = async (...args: Parameters<typeof Resolve>): ReturnType<typeof Resolve> =>
  (await import("#omo-thread-client-runtime")).resolve(...args)

// The typed device and typed address resolvers (seams 3 and 4) load from the same sidecar: the remote module's barrel and
// remote-ops.ts, which the SDK root reaches for devices.*, carry none of the resolver or its refusal texts (slice P1c,
// #15031).
export const resolveTypedDevice = async (
  ...args: Parameters<typeof ResolveTypedDevice>
): ReturnType<typeof ResolveTypedDevice> =>
  (await import("#omo-thread-client-runtime")).resolveTypedDevice(...args)

export const resolveTypedAddress = async (
  ...args: Parameters<typeof ResolveTypedAddress>
): ReturnType<typeof ResolveTypedAddress> =>
  (await import("#omo-thread-client-runtime")).resolveTypedAddress(...args)
