import { OMO_CODE_REGISTRY } from "../contract/codes"
import type { SurfaceExits } from "."

/**
 * `omo daemon stop` (omo-native bin/lib/daemon-operations.js runStopAll): a completed stop or drain exits 0; every
 * failure, including a partial stop or an expired wait, exits 3 (`DAEMON_EXIT.notRunning`). A usage refusal is the
 * parser's exit 2 before any call.
 */
export const DAEMON_STOP: SurfaceExits = {
  ok: 0,
  refused: { exit: 3, codes: Object.keys(OMO_CODE_REGISTRY) },
  rules: [],
}
