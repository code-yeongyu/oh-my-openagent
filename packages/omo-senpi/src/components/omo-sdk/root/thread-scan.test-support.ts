import { fakeClock } from "../../../../../device-service-core/test/local-api/conformance/fake-clock"

export type HealthyRow = {
  readonly kinds: Readonly<Partial<Record<string, readonly string[]>>>
  readonly port?: string
  readonly scanned: boolean
  readonly owner?: string
  readonly reason?: string
  /** Principals the boundary refuses this call to on a ruling: the cell pins the refusal, and no content is produced to scan. */
  readonly notServed?: Readonly<Partial<Record<string, string>>>
}

const absent = {
  kinds: { script: ["not_found"], person: ["not_found"] },
  scanned: false,
  owner: "T1b",
  reason: "the scan's fake host holds no thread with the sample ids",
} as const
const absentRead = { ...absent, kinds: { ...absent.kinds, session: ["not_found"] } }
export const HEALTHY_THREADS: Readonly<Record<string, HealthyRow>> = {
  "threads.entries": absentRead,
  "threads.get": absentRead,
  "threads.wait": absentRead,
  "threads.messages": absent,
  "threads.unload": absent,
  "threads.close": {
    kinds: {
      script: ["caller_context_missing", "not_found"],
      person: ["caller_context_missing", "not_found"],
      session: ["caller_context_missing", "not_found"],
    },
    scanned: false,
    owner: "T1a",
    reason: "the scan's fake host holds no thread (and no extension) with the sample ids",
  },
  "threads.create": {
    kinds: {
      connector: ["not_implemented", "scope_denied"],
      script: ["invalid_arguments", "unsupported"],
      person: ["invalid_arguments", "unsupported"],
      session: ["invalid_arguments", "unsupported"],
    },
    scanned: false,
    owner: "T1b",
    reason: "the scan's fake host holds no thread (and no extension) with the sample ids",
  },
  "threads.extensions.call": {
    kinds: {
      script: ["not_found"],
      person: ["not_found"],
    },
    scanned: false,
    owner: "T1a",
    reason: "the scan's fake host holds no thread (and no extension) with the sample ids",
  },
  "threads.extensions.register": {
    kinds: {
      script: ["invalid_arguments"],
      person: ["invalid_arguments"],
    },
    scanned: false,
    owner: "T1a",
    reason: "the scan's fake host holds no thread (and no extension) with the sample ids",
  },
  "threads.interrupt": {
    kinds: {
      script: ["not_found"],
      person: ["not_found"],
      session: ["not_found"],
    },
    scanned: false,
    owner: "T1a",
    reason: "the scan's fake host holds no thread (and no extension) with the sample ids",
  },
  "threads.restart": {
    kinds: {
      script: ["not_found"],
      person: ["not_found"],
      session: ["not_found"],
    },
    scanned: false,
    owner: "T1a",
    reason: "the scan's fake host holds no thread (and no extension) with the sample ids",
  },
  "threads.list": {
    kinds: {
      script: ["ok"],
      person: ["ok"],
      session: ["ok"],
    },
    scanned: true,
  },
  "threads.harnesses": { kinds: { script: ["ok"], person: ["ok"] }, scanned: true },
  "threads.devices": { kinds: { script: ["ok"], person: ["ok"] }, scanned: true },
  "threads.locate": {
    kinds: {
      script: ["not_found"],
      person: ["not_found"],
      session: ["not_found"],
    },
    scanned: false,
    owner: "T1a",
    reason: "the scan's fake host holds no thread (and no extension) with the sample ids",
  },
  "threads.read": {
    kinds: {
      script: ["cursor_invalid", "not_found", "ok", "sender_not_allowed"],
      person: ["cursor_invalid", "not_found", "ok", "sender_not_allowed"],
      session: ["cursor_invalid", "not_found", "ok"],
    },
    scanned: true,
    port: "ports.store",
  },
  "threads.release": {
    kinds: {
      script: ["not_found", "not_implemented"],
      person: ["not_found", "not_implemented"],
    },
    scanned: false,
    owner: "T1a",
    reason: "the scan's fake host holds no thread (and no extension) with the sample ids",
  },
  "threads.rename": {
    kinds: {
      script: ["invalid_arguments", "not_found"],
      person: ["invalid_arguments", "not_found"],
      session: ["invalid_arguments", "not_found"],
    },
    scanned: false,
    owner: "T1a",
    reason: "the scan's fake host holds no thread (and no extension) with the sample ids",
  },
  "threads.resume": {
    kinds: {
      script: ["not_found"],
      person: ["not_found"],
      session: ["not_found"],
    },
    scanned: false,
    owner: "T1a",
    reason: "the scan's fake host holds no thread (and no extension) with the sample ids",
  },
  "threads.retract": {
    kinds: {
      script: ["not_found"],
      person: ["not_found"],
      session: ["not_found"],
    },
    scanned: false,
    owner: "T1a",
    reason: "the scan's fake host holds no thread (and no extension) with the sample ids",
  },
  "threads.resolve": {
    kinds: {
      script: ["not_found"],
      person: ["not_found"],
      session: ["not_found"],
    },
    scanned: false,
    owner: "T1a",
    reason: "the scan's fake host holds no thread (and no extension) with the sample ids",
  },
  "threads.send": {
    kinds: {
      script: ["not_found", "unsupported"],
      person: ["not_found", "unsupported"],
      session: ["not_found", "unsupported"],
    },
    scanned: false,
    owner: "T1a",
    reason: "the scan's fake host holds no thread (and no extension) with the sample ids",
  },
  "threads.setModel": {
    kinds: {
      script: ["not_found"],
      person: ["not_found"],
      session: ["not_found"],
    },
    scanned: false,
    owner: "T1a",
    reason: "the scan's fake host holds no thread (and no extension) with the sample ids",
  },
  "threads.handoff": {
    scanned: false,
    owner: "T2",
    reason: "the fixture has no thread or declared extension with the sample address",
    kinds: {
      script: ["not_found"],
      person: ["not_found"],
      session: ["not_found"],
    },
  },
  "threads.archive": {
    scanned: false,
    owner: "T2",
    reason: "the fixture has no thread or declared extension with the sample address",
    kinds: {
      script: ["not_found"],
      person: ["not_found"],
      session: ["not_found"],
    },
  },
  "threads.setReasoning": {
    scanned: false,
    owner: "T2",
    reason: "the fixture has no thread or declared extension with the sample address",
    kinds: {
      script: ["not_found"],
      person: ["not_found"],
      session: ["not_found"],
    },
  },
  "threads.extensions.sessionCall": {
    scanned: false,
    owner: "T2",
    reason: "the fixture has no thread or declared extension with the sample address",
    kinds: {
      session: ["not_found"],
    },
    port: "ports.store",
  },
  "threads.extensions.sessionOps": {
    scanned: true,
    kinds: {
      session: ["ok"],
    },
    port: "ports.store",
  },
}

export const SESSION_THREAD_INPUT_FIELDS: Readonly<Record<string, readonly string[]>> = {
  "threads.entries": ["$.error.message"],
  "threads.get": ["$.error.message"],
  "threads.wait": ["$.error.message"],
  "threads.resolve": ["$.error.message"],
  "threads.read": ["$.delivery_id", "$.error.message", "$.thread"],
  "threads.locate": ["$.error.message"],
  "threads.send": ["$.error.message"],
  "threads.resume": ["$.error.message"],
  "threads.retract": ["$.error.message"],
  "threads.interrupt": ["$.error.message"],
  "threads.restart": ["$.error.message"],
  "threads.close": ["$.error.message"],
  "threads.setModel": ["$.error.message"],
  "threads.setReasoning": ["$.error.message"],
  "threads.rename": ["$.error.message"],
  "threads.archive": ["$.error.message"],
  "threads.handoff": ["$.error.message"],
  "threads.extensions.sessionCall": ["$.error.message"],
}

/** Run the healthy scan through the actual thread result, independent of SQLite startup time. Dedicated deadline tests advance the same clock port. */
export function scanTimers(active: () => string | undefined) {
  const virtual = fakeClock()
  return {
    now: () => (active()?.startsWith("threads.") ? virtual.now() : Date.now()),
    after: (ms: number, fn: () => void) => {
      if (active()?.startsWith("threads.")) return virtual.after(ms, fn)
      const id = setTimeout(fn, ms)
      return () => clearTimeout(id)
    },
  }
}
