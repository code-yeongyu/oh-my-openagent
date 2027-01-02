export const SKILL_COMMAND_PREFIX = "/skill:"
// senpi expands `/skill:<name>` into this block BEFORE the input event fires, so the raw prefix
// almost never survives to a handler. Match the NAME ATTRIBUTE: keying off the body would let any
// other skill that merely mentions "ulw-plan" arm the gate by accident.
const EXPANDED_SKILL_BLOCK_PATTERN = /<skill\s+name="([^"]+)"/gi
// The expansion is `<skill name="X" ...>...body...</skill>` followed by the user's own typed text.
// The body is skill documentation, not something the user said, so it is stripped before any
// text matching - otherwise a skill whose docs mention ulw-plan would arm the gate. A truncated
// block with no closing tag is stripped to the end of the input for the same reason.
const EXPANDED_SKILL_BLOCK_BODY_PATTERNS: readonly RegExp[] = [
  /<skill\s+name="[^"]*"[\s\S]*?<\/skill>/gi,
  /<skill\s+name="[^"]*"[\s\S]*$/i,
]
// Input injected programmatically by an extension - never a human keystroke.
export const AGENT_MANUFACTURABLE_INPUT_SOURCE = "extension"
// Replay trusts only the engine's own human-input sources, recorded on the session entry. Anything else
// (absent, `extension`, an unknown or misspelled value, or a value written on the message itself) is
// unknown origin and never arms the user-request channel.
export const REPLAY_TRUSTED_INPUT_SOURCES: ReadonlySet<string> = new Set(["interactive", "rpc"])
const SKILL_MD_PATH_PATTERN = /[\\/]skills[\\/]([^\\/]+)[\\/]SKILL\.md$/i
const PLAN_ARTIFACT_PATH_PATTERN = /(^|[\\/])\.omo[\\/]plans[\\/][^\\/]+\.md$/i
const PLAN_ARTIFACT_PATCH_PATTERN = /\.omo[\\/]plans[\\/][^\s"'`]+\.md/i
const PLAN_ARTIFACT_PATCH_PATTERN_GLOBAL = new RegExp(PLAN_ARTIFACT_PATCH_PATTERN.source, "gi")
const INJECTED_BLOCK_PATTERNS = [
  /<ultrawork-mode>[\s\S]*?<\/ultrawork-mode>/gi,
  /<system-reminder>[\s\S]*?<\/system-reminder>/gi,
]
export const USER_REQUEST_PATTERNS: Readonly<Record<string, RegExp>> = {
  "ulw-plan": /\bulw[-_ ]?plan\b/i,
}
// Own-words requests for a plan before implementation, per the ulw-plan SKILL.md contract. Kept
// deliberately narrow: each alternative requires an explicit planning noun plus a request or
// ordering cue, so ordinary work instructions ("fix the login bug") never arm the gate.
const OWN_WORDS_PLAN_REQUEST_PATTERNS: readonly RegExp[] = [
  // English: "plan this before coding", "make/write/create a (work) plan first", "plan before you code"
  /\b(?:make|write|create|draw|draft|build)\s+(?:me\s+)?(?:a|an|the)?\s*(?:work|implementation|action)?\s*plan\b/i,
  /\bplan\b[^.!?\n]{0,40}\bbefore\s+(?:you\s+)?(?:cod(?:e|ing)|implement|start|work)/i,
  /\bbefore\s+(?:you\s+)?(?:cod(?:e|ing)|implement|start)\b[^.!?\n]{0,40}\bplan\b/i,
  /\bplan\s+(?:it|this|that|the\s+work)\s+(?:out\s+)?first\b/i,
  // Korean: "계획부터 세워줘", "작업 계획을 먼저 세우자", "계획 작성해줘". The Sino-Korean stems (작성/수립) require the
  // 해 that turns the noun into a verb: bare "계획 작성" is a noun phrase, and a pasted transcript
  // saying "승인은 계획 작성까지만 허가" mentions planning without requesting it.
  /계획(?:서)?(?:부터|을|를|\s)*\s*(?:먼저\s*)?(?:세워|세우|짜|작성해|수립해)/,
  /(?:먼저|우선)\s*계획(?:서)?(?:을|를)?\s*(?:세워|세우|짜|작성해|수립해)/,
]
const PLAN_ARTIFACT_PATH_TOOLS: ReadonlySet<string> = new Set(["read", "write", "edit"])

export type PersistedMessage = { readonly message: Record<string, unknown>; readonly inputSource: unknown }

export type ToolResultEvent = {
  readonly toolName: string
  readonly path: string | undefined
  readonly patchText: string | undefined
  readonly writtenFiles: readonly string[]
  readonly isError: boolean
}

export type InputEvent = {
  readonly text: string
  readonly source: string | undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

export function isOwnWordsPlanRequest(text: string): boolean {
  return OWN_WORDS_PLAN_REQUEST_PATTERNS.some((pattern) => pattern.test(text))
}

// Skill names carried by expanded `<skill name="...">` blocks in one input.
export function expandedSkillBlockNames(text: string): readonly string[] {
  const names: string[] = []
  for (const match of text.matchAll(EXPANDED_SKILL_BLOCK_PATTERN)) {
    const name = match[1]?.trim()
    if (name !== undefined && name.length > 0) names.push(name)
  }
  return [...new Set(names)]
}

export function extractSessionId(eventCtx: unknown): string | undefined {
  if (!isRecord(eventCtx) || !isRecord(eventCtx["sessionManager"])) return undefined
  const getSessionId = eventCtx["sessionManager"]["getSessionId"]
  if (typeof getSessionId !== "function") return undefined
  const id: unknown = getSessionId.call(eventCtx["sessionManager"])
  return typeof id === "string" && id.length > 0 ? id : undefined
}

export async function persistedMessages(eventCtx: unknown): Promise<readonly PersistedMessage[] | undefined> {
  if (!isRecord(eventCtx) || !isRecord(eventCtx["sessionManager"])) return undefined
  const manager = eventCtx["sessionManager"]
  // getBranch() answers from the latest compaction window once senpi trims its mirror (senpi#3519),
  // which drops pre-compaction ulw-plan requests, ulw-execute reads, and plan touches; getFullBranch()
  // reads the whole persisted active branch. Older hosts lack it and fall back to getBranch(). Never
  // getEntries(): it returns every branch, including ones the session navigated away from.
  const read = ["getFullBranch", "getBranch"].map((name) => manager[name]).find((fn) => typeof fn === "function")
  if (typeof read !== "function") return undefined
  const entries: unknown = await Reflect.apply(read, manager, [undefined, { withoutImages: true }])
  if (!Array.isArray(entries)) return undefined
  return entries.flatMap((entry: unknown) =>
    isRecord(entry) && entry["type"] === "message" && isRecord(entry["message"])
      ? [{ message: entry["message"], inputSource: entry["inputSource"] }]
      : [],
  )
}

export function userText(content: unknown): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .flatMap((block: unknown) =>
      isRecord(block) && block["type"] === "text" && typeof block["text"] === "string" ? [block["text"]] : [],
    )
    .join("\n")
}

export function toolCalls(
  content: unknown,
): readonly { readonly id: string; readonly name: string; readonly args: unknown }[] {
  if (!Array.isArray(content)) return []
  return content.flatMap((block: unknown) =>
    isRecord(block) &&
    block["type"] === "toolCall" &&
    typeof block["id"] === "string" &&
    typeof block["name"] === "string"
      ? [{ id: block["id"], name: block["name"], args: block["arguments"] }]
      : [],
  )
}

export function writtenFilesFromDetails(details: unknown): readonly string[] {
  if (!isRecord(details)) return []
  const written = details["writtenFiles"]
  if (!isRecord(written) || !Array.isArray(written["files"])) return []
  return written["files"].filter((file): file is string => typeof file === "string")
}

// Leaves `writtenFiles` empty: during a live eval cell each written file already arrives as its own
// `write` tool_result, so reading the cell's details too would count the touch twice. Only the
// session_start replay, whose transcript holds no nested results, fills it in.
export function asToolResultEvent(payload: unknown): ToolResultEvent | undefined {
  if (!isRecord(payload) || payload["type"] !== "tool_result") return undefined
  const toolName = payload["toolName"]
  if (typeof toolName !== "string") return undefined
  const input = payload["input"]
  const path = isRecord(input) && typeof input["path"] === "string" ? input["path"] : undefined
  const patchText = isRecord(input) && typeof input["input"] === "string" ? input["input"] : undefined
  return { toolName, path, patchText, writtenFiles: [], isError: payload["isError"] === true }
}

// Returns the distinct normalized plan paths touched by one tool event: the single tool path for
// read/write/edit, every distinct .omo/plans/*.md match in an apply_patch body, or every matching
// path in a replayed eval result's details.writtenFiles.files (each counted once per event no matter how
// often it repeats). Keys normalize backslashes to forward slashes but otherwise keep the observed
// path, so different worktree roots never collapse.
export function planArtifactPathsTouched(event: ToolResultEvent): readonly string[] {
  if (PLAN_ARTIFACT_PATH_TOOLS.has(event.toolName)) {
    if (event.path === undefined || !PLAN_ARTIFACT_PATH_PATTERN.test(event.path)) return []
    return [normalizePlanPath(event.path)]
  }
  if (event.toolName === "apply_patch") {
    if (event.patchText === undefined) return []
    const matches = event.patchText.match(PLAN_ARTIFACT_PATCH_PATTERN_GLOBAL)
    if (matches === null) return []
    return [...new Set(matches.map(normalizePlanPath))]
  }
  if (event.toolName === "eval" && event.writtenFiles.length > 0) {
    return [
      ...new Set(event.writtenFiles.filter((file) => PLAN_ARTIFACT_PATH_PATTERN.test(file)).map(normalizePlanPath)),
    ]
  }
  return []
}

function normalizePlanPath(path: string): string {
  return path.replace(/\\/g, "/")
}

export function asInputEvent(payload: unknown): InputEvent | undefined {
  if (!isRecord(payload)) return undefined
  const text = payload["text"]
  if (typeof text !== "string") return undefined
  const source = payload["source"]
  return { text, source: typeof source === "string" ? source : undefined }
}

export function stripInjectedBlocks(text: string): string {
  let visible = text
  for (const pattern of INJECTED_BLOCK_PATTERNS) visible = visible.replace(pattern, "")
  for (const pattern of EXPANDED_SKILL_BLOCK_BODY_PATTERNS) visible = visible.replace(pattern, "")
  return visible
}

export function skillNameFromPath(path: string | undefined): string | undefined {
  if (path === undefined) return undefined
  return SKILL_MD_PATH_PATTERN.exec(path)?.[1]
}
