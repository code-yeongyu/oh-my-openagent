import type { ThreadStatus } from "../contracts/results"
import type { EndpointKind } from "../endpoint-registry"

/**
 * A thread threads.locate found (sdk-core/reads.ts), written out apart from the address book so a type-only reader
 * reaches no reader machinery (#15641); ./located-types.pins.test.ts holds it exactly equal to the address book's own
 * fields it is taken from.
 */
export type LocatedThread = {
  readonly thread_id: string
  readonly title: string | null
  readonly cwd: string
  readonly status: ThreadStatus
  readonly session_path: string | null
  readonly endpoint: {
    readonly kind: EndpointKind
    readonly socket: string
    readonly routing_id: string | null
    readonly durable_session_id: string
  } | null
  readonly surface: "tui" | "desktop" | "child" | "daemon" | null
  readonly alive: boolean
  /** A thread on another device: its device id and the address every tool accepts (absent on this device). */
  readonly device?: string
  readonly address?: string
}
