// @ts-check
// The answer shape every install call resolves to (slice C1c, #14960): { kind: "ok", value } or a typed failure.

/**
 * @typedef {import("./install-contract").OmoFailure} Failure
 */
/**
 * @template T
 * @typedef {import("./install-contract").OmoValue<T>} Result
 */

/**
 * @param {Exclude<import("./install-contract").OmoCode, "not_implemented">} code @param {string} message @param {string} next_action
 * @param {Record<string, unknown>} [details] @returns {Failure}
 */
export function failure(code, message, next_action, details) {
  return { kind: "error", error: { code, message, next_action, ...(details === undefined ? {} : { details }) } }
}
