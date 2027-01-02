import { type Credentials, type CredentialStore, serviceOrigin, serviceRefusal } from "@oh-my-opencode/account-core"
import { terminalText } from "@oh-my-opencode/account-core/terminal-text"
import { syncRequestHeaders } from "@oh-my-opencode/memory-core/sync-capabilities"
import { z } from "zod"

import { cliCredentialStore, openCliSession } from "../memory/device-session/cli-session"
import { askTerms, type TermsDialog, type TermsTiming } from "./terms-dialog"

interface Account {
  readonly origin: string
  readonly env: Readonly<Record<string, string | undefined>>
  readonly cwd: string
  readonly store?: CredentialStore
  readonly timing?: TermsTiming & { readonly requestTimeoutMs?: number }
}

const path = "/v1/account/terms"
const failed = "Couldn't confirm that the Terms were accepted. OmO will ask again next time."
const SUMMARY_MAX = 400

function link(value: unknown, fallback: string): string {
  if (typeof value === "string" && value.length <= 512 && terminalText(value) === value && URL.canParse(value)) {
    const url = new URL(value)
    if (url.origin === "https://omo.dev" && url.protocol === "https:" && !url.username && !url.password) return url.href
  }
  return `https://omo.dev/${fallback}`
}

// The service writes the summary. Keep its lines, drop what a terminal would act on, and bound its length.
function summaryText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const text = value
    .split(/\r?\n/)
    .map((line) => terminalText(line).trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
  if (!text) return undefined
  return text.length > SUMMARY_MAX ? `${text.slice(0, SUMMARY_MAX - 1).trimEnd()}…` : text
}

const version = z.string().max(128).transform(terminalText).pipe(z.string().trim().min(1))
const reply = z.object({
  accountEmail: z.string().max(320).transform(terminalText).pipe(z.string().trim().min(1)).optional(),
  currentVersion: version,
  acceptedVersion: version.nullable(),
  mustAsk: z.boolean().optional(),
  summary: z.unknown().optional(),
  termsUrl: z.unknown().optional(),
  privacyUrl: z.unknown().optional(),
})

function question(terms: z.infer<typeof reply>): string {
  const summary = summaryText(terms.summary)
  return [
    `Our Terms changed on ${terms.currentVersion}.`,
    ...(summary === undefined ? [] : ["", summary, ""]),
    `Terms of Service: ${link(terms.termsUrl, "terms")}`,
    `Privacy Policy: ${link(terms.privacyUrl, "privacy")}`,
    "",
    `Accept for ${terms.accountEmail ?? "this account"} on all devices?`,
  ].join("\n")
}

// Recheck the sign-in after the person answers. A sign-out or replacement while the question is open
// must never redirect a decision to another account, even if it has the same Terms version.
function accountRequests(account: Account, lifetime: AbortSignal) {
  const origin = serviceOrigin(account.origin)
  const store = account.store ?? cliCredentialStore(origin)
  const timeoutMs = account.timing?.requestTimeoutMs ?? 2_000
  let identity: { deviceId: string; generation?: string } | undefined
  const sameDevice = (current: Credentials) => {
    identity ??= { deviceId: current.device.id, generation: current.credentialGeneration }
    return identity.deviceId === current.device.id && identity.generation === current.credentialGeneration
  }
  return async (shown?: string) => {
    // A chosen Accept runs to its own timeout: a /new right after the press must not drop it silently.
    const budget = AbortSignal.timeout(timeoutMs)
    const signal = shown === undefined ? AbortSignal.any([lifetime, budget]) : budget
    const session = openCliSession({ ...account, origin, store, signal, log: () => undefined })
    const headers = syncRequestHeaders(await session.accessToken(sameDevice))
    signal.throwIfAborted()
    const body = await session.request(
      path,
      shown === undefined
        ? { headers }
        : {
            method: "PUT",
            headers: { ...headers, "content-type": "application/json" },
            body: JSON.stringify({ version: shown }),
          },
    )
    return reply.parse(body)
  }
}

export async function showTermsNotice(dialog: TermsDialog, account: Account): Promise<void> {
  const { ui, controller } = dialog
  const { signal } = controller
  if (signal.aborted) return
  let submitted: string | undefined
  try {
    const request = accountRequests(account, signal)
    for (let attempt = 0; attempt < 2; attempt++) {
      const terms = await request()
      if (signal.aborted) return
      const { currentVersion, acceptedVersion, mustAsk } = terms
      if (!(mustAsk ?? (acceptedVersion !== null && acceptedVersion !== currentVersion))) return
      if (currentVersion === submitted) break

      if (!(await askTerms(dialog, question(terms), account.timing)) || signal.aborted) return
      submitted = currentVersion
      try {
        const recorded = await request(currentVersion)
        if (recorded.acceptedVersion !== currentVersion) break
        if (terms.accountEmail !== undefined && recorded.accountEmail !== terms.accountEmail) break
      } catch (error) {
        const refusal = serviceRefusal(error)
        if (refusal?.status === 400 && refusal.code === "invalid_request" && !signal.aborted) continue
        break
      }
      if (!signal.aborted) ui.notify("Terms accepted for this account.", "info")
      return
    }
  } catch {
    // A failed initial check is silent. A failed re-read follows a refused acceptance.
    if (submitted === undefined) return
  }
  if (!signal.aborted) ui.notify(failed, "warning")
}
