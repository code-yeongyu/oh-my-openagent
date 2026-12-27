import { mkdirSync, readFileSync, writeFileSync, unlinkSync, renameSync } from "node:fs"
import { join } from "node:path"
import { createHash, randomUUID } from "node:crypto"
import { identityHashesAllowed } from "./collect-host"
import { FEEDBACK_IDEMPOTENCY_KEY, feedbackUploadsDisabled, transmitReport, type SubmitOptions } from "./submit"
import { resultMessage, type FeedbackCommandUi } from "./runtime"

const scope = (value: string) => createHash("sha256").update(value).digest("hex")
export function savePending(
  stateDir: string,
  pending: { json: string; key: string },
  api: string,
  signedIn: boolean,
  cwd?: string,
): boolean {
  const dir = join(stateDir, "feedback")
  const temp = join(dir, randomUUID())
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileSync(temp, JSON.stringify({ ...pending, origin: scope(api), signedIn, project: scope(cwd ?? "") }), {
      mode: 0o600,
      flag: "wx",
    })
    renameSync(temp, join(dir, `${pending.key}.json`))
    return true
  } catch {
    try {
      unlinkSync(temp)
    } catch {
      /* No temporary file was created. */
    }
    return false
  }
}

type Replay = Pick<SubmitOptions, "transport" | "stateDir" | "redact" | "env" | "accessToken" | "apiOrigin"> & {
  cwd?: string
}
export async function retryPending(options: Replay, key: string, ui: FeedbackCommandUi): Promise<void> {
  if (!FEEDBACK_IDEMPOTENCY_KEY.test(key)) return ui.notify("Use /bug retry <saved report key>.", "error")
  if (feedbackUploadsDisabled(options.env)) return ui.notify("Uploads are off. Your report stays local.", "warning")
  const path = join(options.stateDir, "feedback", `${key}.json`)
  let json: string
  let signedIn: boolean
  try {
    const saved = JSON.parse(readFileSync(path, "utf8"))
    if (
      saved.key !== key ||
      saved.origin !== scope(options.apiOrigin) ||
      typeof saved.json !== "string" ||
      typeof saved.signedIn !== "boolean"
    )
      throw Error()
    json = saved.json
    signedIn = saved.signedIn
    const body = JSON.parse(json)
    if (
      (body.installHash || body.sessionHash) &&
      (saved.project !== scope(options.cwd ?? "") ||
        !identityHashesAllowed({ env: options.env, ...(options.cwd ? { session: { cwd: options.cwd } } : {}) }))
    )
      return ui.notify("Identity consent changed. Create a new /bug report instead.", "warning")
  } catch {
    return ui.notify("Cannot read this saved report for the current service. Check the retry key.", "error")
  }
  if (signedIn && !options.accessToken)
    return ui.notify(`Run omo login first, then /bug retry ${key}. Your report stays local.`, "warning")
  const choice = await ui.select(`Resend the saved report ${signedIn ? "with your current account" : "anonymously"}?`, [
    "Send report",
    "Cancel",
  ])
  if (choice !== "Send report") return
  const result = await transmitReport({ ...options, accessToken: signedIn ? options.accessToken : null }, json, key)
  if (result.kind !== "sent")
    return ui.notify(`${resultMessage(result)} Still saved locally. /bug retry ${key}`, "error")
  try {
    unlinkSync(path)
  } catch {
    return ui.notify(`${resultMessage(result)} Could not remove the local copy.`, "warning")
  }
  ui.notify(resultMessage(result), "info")
}
