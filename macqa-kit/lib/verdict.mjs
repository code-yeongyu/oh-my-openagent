// How cases become the verdict of a row. A row passes only when every case it names was judged and passed.

export const PASS = "PASS"
export const FAIL = "FAIL"
export const NOT_RUN = "NOT RUN"

export const passed = (name, facts) => ({ name, verdict: PASS, facts })
export const failed = (name, facts) => ({ name, verdict: FAIL, facts })
export const notRun = (name, facts) => ({ name, verdict: NOT_RUN, facts })
export const judge = (name, isRight, facts) => (isRight ? passed : failed)(name, facts)

export function verdictOf(cases) {
  if (cases.some(({ verdict }) => verdict === FAIL)) return FAIL
  if (cases.length === 0 || cases.some(({ verdict }) => verdict !== PASS)) return NOT_RUN
  return PASS
}

/** The `ROW` lines of a program. A named case it never printed is a failure, and so is a bad exit without a failed case. */
export function casesOf(ran, expected) {
  const cases = ran.out
    .split("\n")
    .map((line) => line.split("\t"))
    .filter(([kind]) => kind === "ROW")
    .map(([, name, , verdict, facts = ""]) => {
      if (verdict === PASS || verdict === FAIL || verdict === NOT_RUN) return { name, verdict, facts }
      return failed(name, `unknown verdict ${verdict}: ${facts}`)
    })
  const why = ran.timedOut ? "killed at its limit" : `exit ${ran.code ?? ran.signal}; ${ran.err.trim().slice(-300)}`
  for (const name of expected) if (!cases.some((one) => one.name === name)) cases.push(failed(name, `no answer: ${why}`))
  if ((ran.timedOut || ran.code !== 0) && verdictOf(cases) !== FAIL) cases.push(failed("exit", why))
  return cases
}
