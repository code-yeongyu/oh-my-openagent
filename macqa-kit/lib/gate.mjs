// Whether this process may touch the desktop at all. Asked before anything else is looked at.

const FORBIDDEN = /mengmota/i

/** The reason to refuse, or undefined. `names` is every name this machine goes by. */
export function refusal({ platform, env, names, host }) {
  if ([...names, host ?? ""].some((name) => FORBIDDEN.test(name))) return "mengmotaMac is never used for this"
  if (platform !== "darwin") return `this is ${platform}, not a Mac`
  if (env.OMO_COMPUTER_QA_SESSION !== "1") return "OMO_COMPUTER_QA_SESSION=1 is not set: only in a disposable QA session"
  if (!host) return "--host <hostname> is missing"
  if (!names.includes(host)) return `--host ${host} is not this machine (${names.join(", ")})`
  return undefined
}
