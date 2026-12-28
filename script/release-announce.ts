#!/usr/bin/env bun
// This script runs in the job that holds the Discord webhook, which installs no dependencies (#16569): it imports
// nothing outside the runtime, so no third-party code shares a process with the key.

const repository = "code-yeongyu/oh-my-openagent"
const stableTag = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
type Release = { tag_name: string; body: string | null; draft: boolean; prerelease: boolean }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function parseRelease(value: unknown): Release {
  if (
    !isRecord(value) ||
    typeof value.tag_name !== "string" ||
    (value.body !== null && typeof value.body !== "string") ||
    typeof value.draft !== "boolean" ||
    typeof value.prerelease !== "boolean"
  )
    throw new AnnouncementError("GitHub returned invalid release metadata")
  return { tag_name: value.tag_name, body: value.body, draft: value.draft, prerelease: value.prerelease }
}

function parseMessageId(value: unknown): string {
  if (!isRecord(value) || typeof value.id !== "string" || !/^\d+$/.test(value.id))
    throw new AnnouncementError("Discord POST did not return a created message")
  return value.id
}
type Fetch = (url: string, init?: RequestInit) => Promise<Response>
type Options = {
  readonly tag: string
  readonly event: "release" | "workflow_dispatch" | "workflow_call"
  readonly webhook: string | undefined
  readonly token?: string
  readonly dryRun: boolean
  readonly probe: boolean
}

class AnnouncementError extends Error {}

export function composeMessage(tag: string, body: string | null): string {
  if (!body?.trim()) throw new AnnouncementError("Release body is empty")
  const paragraphs: string[] = []
  let lines: string[] = []
  let fence: string | undefined
  for (const line of body.replace(/\r\n/g, "\n").trim().split("\n")) {
    const delimiter = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/)
    if (delimiter) {
      if (!fence) fence = delimiter[1]
      else if (delimiter[1][0] === fence[0] && delimiter[1].length >= fence.length && !delimiter[2].trim())
        fence = undefined
    }
    if (!line.trim() && !fence) {
      if (lines.length) paragraphs.push(lines.join("\n").trim())
      lines = []
    } else lines.push(line)
  }
  if (fence) lines.push(fence)
  if (lines.length) paragraphs.push(lines.join("\n").trim())
  const sanitized = paragraphs.map((paragraph) => paragraph.replace(/@(here|everyone)\b/gi, "$1"))
  const headlines = sanitized.filter((paragraph) => /^\*\*.+?\*\*/s.test(paragraph))
  const opening = (headlines[0] ?? sanitized[0]).split("\n")[0].replace(/\*\*/g, "").replace(/\s+/g, " ")
  const sentence = opening.match(/^.*?[.!?](?:\s|$)/)?.[0]?.trim() ?? opening
  const hook = sentence.length <= 300 ? sentence : "New fixes and improvements are ready to install."
  const blocks = [
    `## OmO ${tag.slice(1)}`,
    hook,
    "```sh\ncurl -fsSL https://get.omo.dev/install.sh | bash\n```\n```powershell\nirm https://get.omo.dev/install.ps1 | iex\n```",
  ]
  const footer = `The full notes are at <https://github.com/${repository}/releases/tag/${tag}>`
  for (const paragraph of headlines.slice(0, 4)) {
    if ([...blocks, paragraph, footer].join("\n\n").length >= 2000) break
    blocks.push(paragraph)
  }
  return [...blocks, footer].join("\n\n")
}

async function request(fetcher: Fetch, url: URL, method: string, body?: string, token?: string): Promise<Response> {
  try {
    return await fetcher(url.toString(), {
      method,
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      ...(body === undefined ? {} : { body }),
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    })
  } catch {
    // Transport errors may contain the webhook token; never forward their text.
    throw new AnnouncementError(`${method} request failed`)
  }
}

export async function announce(options: Options, fetcher: Fetch = fetch, log: (line: string) => void = console.log) {
  if (!stableTag.test(options.tag)) {
    if (options.event !== "workflow_dispatch") {
      log(`::notice::Skipping non-stable release ${escapeCommand(options.tag)}`)
      return "skipped"
    }
    throw new AnnouncementError("Tag must be a stable vX.Y.Z release")
  }
  if (!options.webhook?.trim()) throw new AnnouncementError("DISCORD_OMO_RELEASES_WEBHOOK_URL is missing")
  let webhook: URL
  try {
    webhook = new URL(options.webhook)
  } catch {
    throw new AnnouncementError("Webhook URL is invalid")
  }
  if (
    webhook.protocol !== "https:" ||
    webhook.hostname !== "discord.com" ||
    !/^\/api(?:\/v\d+)?\/webhooks\/\d+\/[^/]+\/?$/.test(webhook.pathname)
  ) {
    throw new AnnouncementError("Webhook URL is invalid")
  }
  const response = await request(
    fetcher,
    new URL(`https://api.github.com/repos/${repository}/releases/tags/${options.tag}`),
    "GET",
    undefined,
    options.token,
  )
  if (!response.ok) throw new AnnouncementError(`GitHub release lookup returned HTTP ${response.status}`)
  let metadata: unknown
  try {
    metadata = await response.json()
  } catch {
    throw new AnnouncementError("GitHub returned invalid release metadata")
  }
  const release = parseRelease(metadata)
  if (release.tag_name !== options.tag) throw new AnnouncementError("GitHub returned a different release tag")
  if (release.draft || release.prerelease) return "skipped"
  const content = composeMessage(options.tag, release.body)
  if (options.dryRun) {
    // Release notes are untrusted text, including possible Actions command syntax.
    const marker = crypto.randomUUID()
    log(`::stop-commands::${marker}`)
    log(content)
    log(`Length: ${content.length} characters`)
    log(`::${marker}::`)
    return "dry-run"
  }
  webhook.searchParams.set("wait", "true")
  const posted = await request(
    fetcher,
    webhook,
    "POST",
    JSON.stringify({
      content: options.probe
        ? `Release announcement pipeline check for ${options.tag}; this message deletes itself.`
        : content,
      allowed_mentions: { parse: [] },
    }),
  )
  if (!posted.ok) throw new AnnouncementError(`Discord POST returned HTTP ${posted.status}`)
  let created: unknown
  try {
    created = await posted.json()
  } catch {
    throw new AnnouncementError("Discord POST did not return a created message")
  }
  const messageId = parseMessageId(created)
  if (!options.probe) return "posted"
  const messageUrl = new URL(webhook)
  messageUrl.pathname = `${webhook.pathname.replace(/\/$/, "")}/messages/${messageId}`
  messageUrl.searchParams.delete("wait")
  const deleted = await request(fetcher, messageUrl, "DELETE")
  if (!deleted.ok) throw new AnnouncementError(`Discord DELETE returned HTTP ${deleted.status}`)
  const verified = await request(fetcher, messageUrl, "GET")
  if (verified.status !== 404)
    throw new AnnouncementError(`Discord deletion verification returned HTTP ${verified.status}, expected 404`)
  return "probe"
}

function escapeCommand(value: string): string {
  return value.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A")
}

if (import.meta.main) {
  const tag = process.env.RELEASE_TAG ?? ""
  const webhook = process.env.DISCORD_OMO_RELEASES_WEBHOOK_URL
  if (webhook) console.log(`::add-mask::${escapeCommand(webhook)}`)
  try {
    const event = process.env.ANNOUNCEMENT_EVENT ?? process.env.GITHUB_EVENT_NAME
    if (event !== "release" && event !== "workflow_dispatch" && event !== "workflow_call")
      throw new AnnouncementError("Unsupported workflow event")
    const result = await announce({
      tag,
      event,
      webhook,
      token: process.env.GH_TOKEN,
      dryRun: process.env.DRY_RUN === "true",
      probe: process.env.PROBE === "true",
    })
    console.log(`Release announcement ${escapeCommand(tag)}: ${result}`)
  } catch (error) {
    const reason = error instanceof AnnouncementError ? error.message : "Announcement failed"
    console.error(`::error::Release announcement ${escapeCommand(tag)}: ${reason}`)
    process.exitCode = 1
  }
}
