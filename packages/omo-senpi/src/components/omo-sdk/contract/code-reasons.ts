import type { OmoCode } from "./codes"

// The closed `details.reason` set of each code whose failures carry one. Read by the parity checker and the exit
// projection's test, never by a call at run time, so it stays out of the shipped registry and every bundle.
export const CODE_REASONS: Partial<Record<OmoCode, readonly string[]>> = {
  install_failed: [
    "engine_missing",
    "manager_not_started",
    "manager_failed",
    "not_moved",
    "file_held",
    "versioned",
    "binary_install",
  ],
}
