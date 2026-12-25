/** @jsxImportSource @opentui/solid */
import { Show } from "solid-js"

// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Hermes TUI screens reimplemented as OpenTUI widgets (S6-T01..T10,
// W10). The upstream ui-tui is Ink (React for terminals) vendored
// under a do-not-lift license posture (no LICENSE in-tree), so no
// Ink code is copied: these components follow the existing
// btw.tsx/lanes.tsx/components.tsx patterns in this port (pure
// view-model line builders + thin Solid wrappers over <box>/<text>).
// All data is props-driven from gateway-shaped view models (the
// hermes-tui-gateway method results); rendering never fetches,
// spawns, or holds timers.

export interface HermesSessionView {
  sessionId: string
  title?: string
  status?: string
  updatedAtMs?: number
  pinned?: boolean
}

export interface HermesMessageView {
  role: "user" | "assistant" | "system" | "tool" | string
  text: string
  /** Streaming state: "thinking" and "streaming" decorate the line. */
  state?: "thinking" | "streaming" | "done" | string
}

export interface HermesToolCallView {
  id: string
  name: string
  argsText?: string
  status?: "pending" | "running" | "completed" | "failed" | string
  resultText?: string
}

export interface HermesApprovalView {
  id: string
  command: string
  detail?: string
  options: readonly string[]
}

export interface HermesModelOptionView {
  modelId: string
  label?: string
  current?: boolean
}

export interface HermesSkillView {
  name: string
  description?: string
  trusted?: boolean
}

export interface HermesCronJobView {
  id: string
  name?: string
  schedule?: string
  status?: string
  nextRunMs?: number
}

export interface HermesGatewayStatusView {
  running: boolean
  methodCount?: number
  detail?: string
}

function nonEmpty(value: string | undefined): string | undefined {
  return value !== undefined && value.trim() !== "" ? value.trim() : undefined
}

// ---------------------------------------------------------------------------
// Pure view-model line builders (tested without rendering)
// ---------------------------------------------------------------------------

export function hermesSessionListLines(sessions: readonly HermesSessionView[] | null | undefined): string[] {
  if (!Array.isArray(sessions) || sessions.length === 0) return ["Sessions: none"]
  return sessions.map((session) => {
    const pin = session.pinned === true ? " [pinned]" : ""
    const status = nonEmpty(session.status)
    const title = nonEmpty(session.title) ?? session.sessionId
    return `  ${session.sessionId} ${title}${status !== undefined ? ` [${status}]` : ""}${pin}`
  })
}

export function hermesTranscriptLines(messages: readonly HermesMessageView[] | null | undefined): string[] {
  if (!Array.isArray(messages) || messages.length === 0) return ["(no messages)"]
  const lines: string[] = []
  for (const message of messages) {
    const role = message.role.toUpperCase()
    const suffix = message.state === "thinking" ? " (thinking...)" : message.state === "streaming" ? " ..." : ""
    const bodyLines = message.text.split("\n")
    const first = bodyLines[0] ?? ""
    lines.push(`${role}${suffix}: ${first}`)
    for (const extra of bodyLines.slice(1)) lines.push(`  ${extra}`)
  }
  return lines
}

export function hermesToolCallLines(call: HermesToolCallView): string[] {
  const status = nonEmpty(call.status) ?? "pending"
  const lines = [`tool ${call.name} (${status})`]
  if (nonEmpty(call.argsText) !== undefined) lines.push(`  args: ${call.argsText?.trim()}`)
  if (call.status === "failed" && nonEmpty(call.resultText) !== undefined) lines.push(`  error: ${call.resultText?.trim()}`)
  else if (nonEmpty(call.resultText) !== undefined && call.status !== "pending") lines.push(`  result: ${call.resultText?.trim()}`)
  return lines
}

export function hermesApprovalLines(view: HermesApprovalView): string[] {
  const lines = [`approval ${view.id}: ${view.command}`]
  if (nonEmpty(view.detail) !== undefined) lines.push(`  ${view.detail?.trim()}`)
  lines.push(`  options: ${view.options.join(" | ")}`)
  return lines
}

export function hermesClarifyLines(view: { id: string; question: string }): string[] {
  return [`clarify ${view.id}: ${view.question}`]
}

export function hermesModelPickerLines(models: readonly HermesModelOptionView[] | null | undefined): string[] {
  if (!Array.isArray(models) || models.length === 0) return ["Models: none configured"]
  return models.map((model) => `  ${model.current === true ? ">" : " "} ${model.label ?? model.modelId}${model.current === true ? " (current)" : ""}`)
}

export function hermesSkillsLines(skills: readonly HermesSkillView[] | null | undefined): string[] {
  if (!Array.isArray(skills) || skills.length === 0) return ["Skills: none"]
  return skills.map((skill) => {
    const trust = skill.trusted === false ? " [untrusted]" : ""
    const desc = nonEmpty(skill.description)
    return `  ${skill.name}${trust}${desc !== undefined ? ` - ${desc}` : ""}`
  })
}

export function hermesCronLines(jobs: readonly HermesCronJobView[] | null | undefined): string[] {
  if (!Array.isArray(jobs) || jobs.length === 0) return ["Cron: no jobs"]
  return jobs.map((job) => {
    const name = nonEmpty(job.name) ?? job.id
    const schedule = nonEmpty(job.schedule)
    const status = nonEmpty(job.status)
    return `  ${name}${schedule !== undefined ? ` [${schedule}]` : ""}${status !== undefined ? ` ${status}` : ""}`
  })
}

export function hermesGatewayStatusLines(view: HermesGatewayStatusView): string[] {
  const lines = [`gateway: ${view.running ? "running" : "stopped"}`]
  if (view.methodCount !== undefined) lines.push(`methods: ${view.methodCount}`)
  if (nonEmpty(view.detail) !== undefined) lines.push(`  ${view.detail?.trim()}`)
  return lines
}

export function hermesQueuedLines(queued: readonly string[] | null | undefined): string[] {
  if (!Array.isArray(queued) || queued.length === 0) return ["queue: empty"]
  return queued.map((text, index) => `  ${index + 1}. ${text}`)
}

export function hermesSlashCatalogLines(catalog: readonly { name: string; description?: string }[] | null | undefined): string[] {
  if (!Array.isArray(catalog) || catalog.length === 0) return ["commands: none"]
  return catalog.map((entry) => `  /${entry.name}${nonEmpty(entry.description) !== undefined ? ` - ${entry.description?.trim()}` : ""}`)
}

// ---------------------------------------------------------------------------
// Thin Solid wrappers (btw.tsx pattern)
// ---------------------------------------------------------------------------

function LinesBox(props: { title: string; lines: string[] }) {
  return (
    <box title={props.title} flexDirection="column">
      {props.lines.map((line) => (
        <text>{line}</text>
      ))}
    </box>
  )
}

export function HermesSessionList(props: { sessions?: readonly HermesSessionView[] | null }) {
  const lines = hermesSessionListLines(props.sessions ?? null)
  return <LinesBox title="Hermes sessions" lines={lines} />
}

export function HermesTranscript(props: { messages?: readonly HermesMessageView[] | null }) {
  const lines = hermesTranscriptLines(props.messages ?? null)
  return <LinesBox title="Hermes transcript" lines={lines} />
}

export function HermesToolCallBlock(props: { call: HermesToolCallView }) {
  return <LinesBox title="Tool call" lines={hermesToolCallLines(props.call)} />
}

export function HermesApprovalPrompt(props: { view: HermesApprovalView; onClose?: () => void }) {
  const lines = hermesApprovalLines(props.view)
  return (
    <box title="Approval required" flexDirection="column">
      {lines.map((line) => (
        <text>{line}</text>
      ))}
      {props.onClose ? <text onMouseDown={props.onClose}>[x] dismiss</text> : null}
    </box>
  )
}

export function HermesClarifyPrompt(props: { view: { id: string; question: string } }) {
  return <LinesBox title="Clarify" lines={hermesClarifyLines(props.view)} />
}

export function HermesModelPicker(props: { models?: readonly HermesModelOptionView[] | null }) {
  return <LinesBox title="Model picker" lines={hermesModelPickerLines(props.models ?? null)} />
}

export function HermesSkillsBrowser(props: { skills?: readonly HermesSkillView[] | null }) {
  return <LinesBox title="Skills" lines={hermesSkillsLines(props.skills ?? null)} />
}

export function HermesCronJobsView(props: { jobs?: readonly HermesCronJobView[] | null }) {
  return <LinesBox title="Cron" lines={hermesCronLines(props.jobs ?? null)} />
}

export function HermesGatewayStatus(props: { view: HermesGatewayStatusView }) {
  return <LinesBox title="Gateway" lines={hermesGatewayStatusLines(props.view)} />
}

export function HermesQueuedMessages(props: { queued?: readonly string[] | null }) {
  return <LinesBox title="Queued" lines={hermesQueuedLines(props.queued ?? null)} />
}

export function HermesSlashCatalog(props: { catalog?: readonly { name: string; description?: string }[] | null }) {
  return <LinesBox title="Commands" lines={hermesSlashCatalogLines(props.catalog ?? null)} />
}

export function HermesFooterStatus(props: { view?: HermesGatewayStatusView | null }) {
  const lines = props.view !== undefined && props.view !== null ? hermesGatewayStatusLines(props.view) : []
  if (lines.length === 0) {
    return (
      <Show when={false}>
        <text> </text>
      </Show>
    )
  }
  return <text>{lines.join(" | ")}</text>
}
