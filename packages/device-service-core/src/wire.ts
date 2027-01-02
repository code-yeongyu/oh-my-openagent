// The local API's wire vocabulary for consumers outside device-service-core that may not reach local-api/ directly (guard
// G1 S1): the remote module's public types (omo-senpi components/remote types.ts, codes.ts). Re-exports from the
// import-free local-api leaf files only, so it adds nothing to their import closure.

import { LocalApiError } from "./local-api/errors"
export { LocalApiError }

export class AttachClosedError extends LocalApiError {
  readonly written: boolean

  constructor(reason: string, options: { command_id?: string; written: boolean }) {
    super("closed", reason, options)
    this.written = options.written
  }
}

export type {
  CommandLocated,
  CommandRpc,
  CommandStateEvent,
  ControlAttachState,
  ControlSessionWakeState,
  JsonObject,
  JsonValue,
  SnapshotBody,
  Status,
} from "./local-api/protocol"
export type { ClientErrorCode, ErrorCode } from "./local-api/vocabulary"
