import { OMO_CODE_REGISTRY } from "../contract/codes"
import type { SurfaceExits } from "."

/** Every registered code decided as \`omo setup\` and \`omo update\` decide it today: a refusal exits 1. */
const REFUSED = { exit: 1, codes: Object.keys(OMO_CODE_REGISTRY) }

/**
 * \`omo update\` (omo-native bin/lib/self-update.js and compiled-update.ts, over install-calls.js INSTALL_UPDATE_EXITS):
 * a failed package manager and a failed versioned install pass their own status through; every other failure exits 1.
 * The usage refusal (exit 2) is the parser's, before any call.
 */
export const INSTALL_UPDATE: SurfaceExits = {
  ok: 0,
  refused: REFUSED,
  rules: [
    { code: "install_failed", details: { reason: "manager_failed" }, exitFrom: "exit_status" },
    { code: "install_failed", details: { reason: "versioned" }, exitFrom: "exit_status" },
  ],
}

/** \`omo setup\` (omo-native bin/lib/setup-import.js): a failure ends through the shared fatal report, exit 1. */
export const INSTALL_SETUP: SurfaceExits = { ok: 0, refused: REFUSED, rules: [] }
