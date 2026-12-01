// Vendored from sisyphuslabs/omo-relay-daemon@137cf5563d8c14c9dcb4c0133c08b5953cac492f packages/local-api/src/validate-engine-health.ts
import type { EngineHealthRow } from "./protocol-status.ts";
import { fail, known, oneOf, text, uint } from "./validate-fields.ts";

// 0.1.57 (omo#15844): status.engines, the per-endpoint health a status.get {engines: true} answer carries.
const STATES = ["observed", "degraded"] as const;
/** An engine error code (timeout), an errno (ENOENT) or an error class (TypeError); never message text. */
const FAILURE_CODE = /^[A-Za-z_]{1,64}$/;
const ENDPOINT_MAX_CHARS = 64;
const ENGINES_MAX = 1024;
const COUNT_MAX = 1_000_000;

const engineHealthRowOf = (v: unknown, at: string): EngineHealthRow => {
  const m = known(v, ["endpoint", "state", "rows", "listed"], ["failure"], at);
  const failure = m["failure"];
  return {
    endpoint: text(m["endpoint"], ENDPOINT_MAX_CHARS, `${at}.endpoint`),
    state: oneOf(STATES, m["state"], `${at}.state`),
    rows: uint(m["rows"], 0, COUNT_MAX, `${at}.rows`),
    listed: uint(m["listed"], 0, COUNT_MAX, `${at}.listed`),
    ...(failure === undefined ? {} : { failure: failureOf(failure, `${at}.failure`) }),
  };
};

const failureOf = (v: unknown, at: string): NonNullable<EngineHealthRow["failure"]> => {
  const m = known(v, ["code", "at_ms"], [], at);
  const code = m["code"];
  return {
    code: typeof code === "string" && FAILURE_CODE.test(code) ? code : fail(`${at}.code`),
    at_ms: uint(m["at_ms"], 0, Number.MAX_SAFE_INTEGER, `${at}.at_ms`),
  };
};

export const engineHealthRowsOf = (v: unknown): readonly EngineHealthRow[] =>
  Array.isArray(v) && v.length <= ENGINES_MAX
    ? v.map((row, i) => engineHealthRowOf(row, `status.engines[${i}]`))
    : fail("status.engines");
