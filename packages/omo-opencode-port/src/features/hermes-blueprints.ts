// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: `hermes-agent` cron/blueprint_catalog.py (AutomationBlueprint
// slot schema, fill_blueprint validates into ordinary create_job kwargs),
// cron/blueprint_plugins.py (ctx.register_automation_blueprint, namespaced
// keys, dry-fill at registration), cron/skill_blueprints.py (skill
// frontmatter metadata.hermes.blueprint bridge), cron/suggestions.py
// (consent-first suggestions, dedup latch, pending cap 5),
// cron/suggestion_catalog.py (curated starters), cron/scripts/classify_items.py
// (proactive-monitor classifier). W7 rows H443-H448 (S4-B01..B06) + H938.
// A blueprint is never a second job engine: filling one produces ordinary
// cron-store create input, instantiated through the injected cron store
// dep by exact name.

import { join } from "node:path"
import { existsSync, readFileSync } from "node:fs"
import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import {
  atomicWriteHermesCronJson,
  type HermesCronCreateInput,
  type HermesCronJob,
  type HermesCronResult,
  HermesCronStore,
} from "./hermes-cron-store.ts"

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}
function fail<T>(code: string, error: string, missingDep?: string): HermesCronResult<T> {
  return { ok: false, code, error: `${code}: ${error}`, ...(missingDep !== undefined ? { missingDep } : {}) }
}
function succeed<T>(value: T): HermesCronResult<T> {
  return { ok: true, value }
}

// ---------------------------------------------------------------------------
// Blueprint definition + slot schema (B01, B02)
// ---------------------------------------------------------------------------

export type HermesBlueprintSlotType = "time" | "enum" | "text" | "weekdays"

export interface HermesBlueprintSlot {
  name: string
  type: HermesBlueprintSlotType
  label?: string
  default?: string
  options?: readonly string[]
  optional?: boolean
  /** Non-strict slots are suggestions validated downstream (the deliver slot). */
  strict?: boolean
}

export interface HermesAutomationBlueprint {
  key: string
  title: string
  description: string
  category: string
  schedule_template: string
  prompt_template: string
  slots: readonly HermesBlueprintSlot[]
  deliver_default?: string
  skills?: readonly string[]
  tags?: readonly string[]
  plugin?: string
  no_agent?: boolean
  monitor_script?: string
  enabled_toolsets?: readonly string[] | null
}

export const HERMES_BLUEPRINT_WEEKDAY_PRESETS: Readonly<Record<string, string>> = {
  everyday: "*",
  daily: "*",
  weekdays: "1-5",
  weekends: "0,6",
  sunday: "0",
  monday: "1",
  tuesday: "2",
  wednesday: "3",
  thursday: "4",
  friday: "5",
  saturday: "6",
}

const SLOT_NAME_RE = /^[a-z][a-z0-9_]*$/

export function validateHermesBlueprintShape(value: unknown, opts: { pluginKey?: string } = {}): HermesCronResult<HermesAutomationBlueprint> {
  if (!isRecord(value)) return fail("hermes_blueprint_invalid", "blueprint must be an object")
  const keyRaw = typeof value["key"] === "string" ? (value["key"] as string).trim() : ""
  if (keyRaw === "" || /\s/.test(keyRaw)) return fail("hermes_blueprint_invalid", "blueprint key must be a non-empty token without spaces")
  const title = typeof value["title"] === "string" ? (value["title"] as string).trim() : ""
  if (title === "") return fail("hermes_blueprint_invalid", `blueprint '${keyRaw}' requires a title`)
  const scheduleTemplate = typeof value["schedule_template"] === "string" ? (value["schedule_template"] as string).trim() : ""
  if (scheduleTemplate === "") return fail("hermes_blueprint_invalid", `blueprint '${keyRaw}' requires a schedule_template`)
  const promptTemplate = typeof value["prompt_template"] === "string" ? (value["prompt_template"] as string) : ""
  if (promptTemplate.trim() === "") return fail("hermes_blueprint_invalid", `blueprint '${keyRaw}' requires a prompt_template`)
  const slotsRaw = Array.isArray(value["slots"]) ? (value["slots"] as unknown[]) : []
  const slots: HermesBlueprintSlot[] = []
  for (const raw of slotsRaw) {
    if (!isRecord(raw)) return fail("hermes_blueprint_invalid", `blueprint '${keyRaw}' has a non-object slot`)
    const name = typeof raw["name"] === "string" ? (raw["name"] as string).trim() : ""
    const type = raw["type"]
    if (!SLOT_NAME_RE.test(name)) return fail("hermes_blueprint_invalid", `blueprint '${keyRaw}' slot name '${name}' is invalid`)
    if (type !== "time" && type !== "enum" && type !== "text" && type !== "weekdays") {
      return fail("hermes_blueprint_invalid", `blueprint '${keyRaw}' slot '${name}' has unknown type '${String(type)}'`)
    }
    slots.push({
      name,
      type: type as HermesBlueprintSlotType,
      ...(typeof raw["label"] === "string" ? { label: raw["label"] as string } : {}),
      ...(typeof raw["default"] === "string" ? { default: raw["default"] as string } : {}),
      ...(Array.isArray(raw["options"]) ? { options: (raw["options"] as unknown[]).filter((o): o is string => typeof o === "string") } : {}),
      ...(raw["optional"] === true ? { optional: true } : {}),
      ...(raw["strict"] === true ? { strict: true } : {}),
    })
  }
  // Placeholder binding: every {placeholder} must be a slot name or a
  // derived minute/hour/dow from a time/weekdays slot.
  const allowed = new Set<string>(slots.map((s) => s.name))
  if (slots.some((s) => s.type === "time")) { allowed.add("minute"); allowed.add("hour") }
  if (slots.some((s) => s.type === "weekdays")) allowed.add("dow")
  for (const template of [scheduleTemplate, promptTemplate]) {
    for (const match of template.matchAll(/\{([a-z0-9_]+)\}/gi)) {
      if (!allowed.has(match[1]!)) {
        return fail("hermes_blueprint_placeholder_unbound", `blueprint '${keyRaw}' placeholder {${match[1]}} binds to no slot (derived minute/hour/dow allowed from time/weekdays slots)`)
      }
    }
  }
  const plugin = typeof value["plugin"] === "string" ? (value["plugin"] as string) : opts.pluginKey?.split(":")[0]
  const blueprint: HermesAutomationBlueprint = {
    key: keyRaw,
    title,
    description: typeof value["description"] === "string" ? (value["description"] as string) : "",
    category: typeof value["category"] === "string" ? (value["category"] as string) : "general",
    schedule_template: scheduleTemplate,
    prompt_template: promptTemplate,
    slots,
    ...(typeof value["deliver_default"] === "string" ? { deliver_default: value["deliver_default"] as string } : {}),
    ...(Array.isArray(value["skills"]) ? { skills: (value["skills"] as unknown[]).filter((s): s is string => typeof s === "string") } : {}),
    ...(Array.isArray(value["tags"]) ? { tags: (value["tags"] as unknown[]).filter((s): s is string => typeof s === "string") } : {}),
    ...(plugin !== undefined ? { plugin } : {}),
    ...(value["no_agent"] === true ? { no_agent: true } : {}),
    ...(typeof value["monitor_script"] === "string" ? { monitor_script: value["monitor_script"] as string } : {}),
    ...(value["enabled_toolsets"] === null || Array.isArray(value["enabled_toolsets"]) ? { enabled_toolsets: (value["enabled_toolsets"] as string[] | null) ?? null } : {}),
  }
  return succeed(blueprint)
}

export interface HermesBlueprintFilled {
  blueprint: HermesAutomationBlueprint
  values: Record<string, string>
  schedule: string
  prompt: string
  deliver: string
}

export function parseHermesBlueprintTimeSlot(value: string): { minute: string; hour: string } | null {
  const trimmed = value.trim().toLowerCase().replace(/\s+/g, "")
  const match = /^(\d{1,2})(?::(\d{2}))?(am|pm)?$/.exec(trimmed)
  if (match === null) return null
  let hour = Number(match[1])
  const minute = match[2] === undefined ? 0 : Number(match[2])
  const meridiem = match[3]
  if (meridiem !== undefined) {
    if (hour < 1 || hour > 12) return null
    hour = (hour % 12) + (meridiem === "pm" ? 12 : 0)
  }
  if (hour > 23 || minute > 59) return null
  return { minute: String(minute), hour: String(hour) }
}

export function resolveHermesBlueprintWeekdays(value: string): string | null {
  const preset = HERMES_BLUEPRINT_WEEKDAY_PRESETS[value.trim().toLowerCase()]
  if (preset !== undefined) return preset
  // Comma list of weekday names -> cron DOW numbers.
  const names: Record<string, string> = { sun: "0", mon: "1", tue: "2", wed: "3", thu: "4", fri: "5", sat: "6" }
  const parts = value.split(/[,\s]+/).filter((p) => p !== "" && p.toLowerCase() !== "and")
  const mapped: string[] = []
  for (const part of parts) {
    const key = part.toLowerCase().slice(0, 3)
    const dow = names[key]
    if (dow === undefined) return null
    if (!mapped.includes(dow)) mapped.push(dow)
  }
  return mapped.length > 0 ? mapped.join(",") : null
}

/** fill_blueprint parity: validate values into a ready create_job spec. */
export function fillHermesBlueprint(blueprint: HermesAutomationBlueprint, rawValues: Record<string, unknown>): HermesCronResult<HermesBlueprintFilled> {
  const values: Record<string, string> = {}
  for (const slot of blueprint.slots) {
    const provided = rawValues[slot.name]
    const value = typeof provided === "string" && provided.trim() !== "" ? provided.trim() : slot.default
    if (value === undefined) {
      if (slot.optional === true) continue
      return fail("hermes_blueprint_slot_required", `blueprint '${blueprint.key}' slot '${slot.name}' is required (no default)`)
    }
    if (slot.type === "enum" && slot.options !== undefined && slot.options.length > 0 && !slot.options.includes(value)) {
      if (slot.strict === true) return fail("hermes_blueprint_slot_option_refused", `slot '${slot.name}' value '${value}' is not one of ${slot.options.join(", ")}`)
      // Non-strict slots are suggestions validated downstream.
      values[slot.name] = value
      continue
    }
    values[slot.name] = value
  }
  const derived: Record<string, string> = {}
  for (const slot of blueprint.slots) {
    const value = values[slot.name]
    if (value === undefined) continue
    if (slot.type === "time") {
      const parsed = parseHermesBlueprintTimeSlot(value)
      if (parsed === null) return fail("hermes_blueprint_time_invalid", `slot '${slot.name}' value '${value}' is not a clock time like 9am or 14:30`)
      derived["minute"] = parsed.minute
      derived["hour"] = parsed.hour
    }
    if (slot.type === "weekdays") {
      const dow = resolveHermesBlueprintWeekdays(value)
      if (dow === null) return fail("hermes_blueprint_weekdays_invalid", `slot '${slot.name}' value '${value}' is not a weekday preset or list`)
      derived["dow"] = dow
    }
  }
  const render = (template: string): string => template.replace(/\{([a-z0-9_]+)\}/gi, (_m, name: string) => {
    const key = String(name)
    if (key in values) return values[key]!
    if (key in derived) return derived[key]!
    return `{${key}}`
  })
  const schedule = render(blueprint.schedule_template)
  if (/\{[a-z0-9_]+\}/i.test(schedule)) {
    return fail("hermes_blueprint_unresolved_placeholder", `blueprint '${blueprint.key}' schedule still carries an unresolved placeholder after fill: ${schedule}`)
  }
  const prompt = render(blueprint.prompt_template)
  const deliverRaw = values["deliver"]
  const deliver = deliverRaw !== undefined && deliverRaw.trim() !== "" ? deliverRaw : blueprint.deliver_default ?? "origin"
  return succeed({ blueprint, values, schedule, prompt, deliver })
}

// Renderers (B02): form schema, slash command, seed prompt, deep-link.
export function hermesBlueprintFormSchema(blueprint: HermesAutomationBlueprint): Record<string, unknown> {
  return {
    key: blueprint.key,
    title: blueprint.title,
    description: blueprint.description,
    category: blueprint.category,
    fields: blueprint.slots.map((slot) => ({
      name: slot.name,
      type: slot.type,
      label: slot.label ?? slot.name,
      ...(slot.default !== undefined ? { default: slot.default } : {}),
      ...(slot.options !== undefined ? { options: [...slot.options] } : {}),
      optional: slot.optional === true,
      strict: slot.strict !== false,
    })),
  }
}

export function hermesBlueprintSlashCommand(blueprint: HermesAutomationBlueprint, values: Record<string, string> = {}): string {
  const pairs = blueprint.slots
    .map((slot) => {
      const value = values[slot.name] ?? slot.default
      return value !== undefined ? `${slot.name}=${value}` : null
    })
    .filter((p): p is string => p !== null)
  return pairs.length > 0 ? `/blueprint ${blueprint.key} ${pairs.join(" ")}` : `/blueprint ${blueprint.key}`
}

export function hermesBlueprintSeedPrompt(blueprint: HermesAutomationBlueprint, values: Record<string, unknown>): HermesCronResult<string> {
  const filled = fillHermesBlueprint(blueprint, values)
  if (!filled.ok) return filled
  return succeed([
    `Create a scheduled automation from blueprint '${blueprint.key}' (${blueprint.title}).`,
    `Schedule: ${filled.value.schedule}`,
    `Prompt: ${filled.value.prompt}`,
    `Deliver to: ${filled.value.deliver}`,
    blueprint.skills !== undefined && blueprint.skills.length > 0 ? `Skills: ${blueprint.skills.join(", ")}` : "",
  ].filter((l) => l !== "").join("\n"))
}

export function hermesBlueprintDeeplink(blueprint: HermesAutomationBlueprint): string {
  return `omo-port://blueprints/${encodeURIComponent(blueprint.key)}`
}

// ---------------------------------------------------------------------------
// Catalog (B01 curated entries + H938 inventory) and plugin blueprints (B03)
// ---------------------------------------------------------------------------

export const HERMES_BUILTIN_BLUEPRINTS: readonly HermesAutomationBlueprint[] = [
  {
    key: "daily-briefing",
    title: "Daily briefing",
    description: "A morning digest of calendar, mail highlights, and overnight changes.",
    category: "productivity",
    schedule_template: "{minute} {hour} * * *",
    prompt_template: "Summarize overnight changes, today's calendar highlights, and anything needing attention.",
    slots: [{ name: "time", type: "time", label: "Time", default: "8am" }],
    deliver_default: "origin",
    tags: ["digest", "morning"],
  },
  {
    key: "important-mail-monitor",
    title: "Important mail monitor",
    description: "Watch the inbox classifier output and surface only urgent items.",
    category: "monitoring",
    schedule_template: "every 30m",
    prompt_template: "Review the classifier output; brief me only on urgent items.",
    slots: [{ name: "interval", type: "text", label: "Interval label", default: "every 30m", optional: true }],
    deliver_default: "origin",
    monitor_script: "classify_items.py",
    tags: ["mail", "alerts"],
  },
  {
    key: "weekly-review",
    title: "Weekly review",
    description: "A Sunday evening review of the week's work and open loops.",
    category: "productivity",
    schedule_template: "{minute} {hour} * * 0",
    prompt_template: "Review this week: shipped work, open loops, and next week's priorities.",
    slots: [{ name: "time", type: "time", label: "Time", default: "18:00" }],
    deliver_default: "origin",
    tags: ["review", "weekly"],
  },
  {
    key: "standup",
    title: "Weekday standup",
    description: "A weekday standup note assembled from yesterday's activity.",
    category: "productivity",
    schedule_template: "{minute} {hour} * * 1-5",
    prompt_template: "Draft today's standup from yesterday's completed work and today's plan.",
    slots: [
      { name: "time", type: "time", label: "Time", default: "9am" },
      { name: "days", type: "weekdays", label: "Days", default: "weekdays", optional: true },
    ],
    deliver_default: "origin",
    tags: ["standup", "weekday"],
  },
  {
    key: "nightly-cleanup",
    title: "Nightly cleanup",
    description: "Nightly housekeeping pass over scratch files and stale artifacts.",
    category: "maintenance",
    schedule_template: "{minute} {hour} * * *",
    prompt_template: "Run the nightly cleanup checklist and report what was reclaimed.",
    slots: [{ name: "time", type: "time", label: "Time", default: "2am" }],
    deliver_default: "local",
    tags: ["maintenance"],
  },
  {
    key: "hourly-digest",
    title: "Hourly digest",
    description: "An hourly roll-up of new notifications and mentions.",
    category: "productivity",
    schedule_template: "every 60m",
    prompt_template: "Summarize new notifications from the last hour.",
    slots: [],
    deliver_default: "origin",
    tags: ["digest", "hourly"],
  },
  {
    key: "weekend-briefing",
    title: "Weekend briefing",
    description: "A weekend-morning briefing covering the week ahead.",
    category: "productivity",
    schedule_template: "{minute} {hour} * * 0,6",
    prompt_template: "Brief me on the week ahead and anything that needs weekend attention.",
    slots: [
      { name: "time", type: "time", label: "Time", default: "10am" },
      { name: "days", type: "weekdays", label: "Days", default: "weekends", optional: true },
    ],
    deliver_default: "origin",
    tags: ["briefing", "weekend"],
  },
  {
    key: "release-watch",
    title: "Release watch",
    description: "Watch upstream releases and report notable changes.",
    category: "monitoring",
    schedule_template: "0 9 * * 1",
    prompt_template: "Check for new upstream releases this week and summarize notable changes.",
    slots: [{ name: "deliver", type: "text", label: "Deliver to", default: "origin", optional: true, strict: false }],
    deliver_default: "origin",
    tags: ["releases"],
  },
]

export class HermesBlueprintCatalog {
  private readonly blueprints = new Map<string, HermesAutomationBlueprint>()

  constructor(registerBuiltins = true) {
    if (registerBuiltins) {
      for (const blueprint of HERMES_BUILTIN_BLUEPRINTS) this.blueprints.set(blueprint.key, blueprint)
    }
  }

  list(): HermesAutomationBlueprint[] {
    return [...this.blueprints.values()].map((b) => structuredClone(b) as HermesAutomationBlueprint)
  }

  get(key: string): HermesAutomationBlueprint | null {
    return this.blueprints.get(key) ?? null
  }

  /** Plugin registration (B03): keys namespace as <plugin>:<key>, dry-filled when defaults allow. */
  registerPluginBlueprint(pluginName: string, definition: unknown): HermesCronResult<HermesAutomationBlueprint> {
    if (!isRecord(definition)) return fail("hermes_blueprint_invalid", "plugin blueprint must be an object")
    const pluginKey = typeof definition["key"] === "string" ? (definition["key"] as string).trim() : ""
    if (pluginKey.includes(":")) return fail("hermes_blueprint_plugin_key_invalid", `plugin blueprint key '${pluginKey}' must not carry its own namespace`)
    const namespaced = `${pluginName}:${pluginKey}`
    const validated = validateHermesBlueprintShape({ ...definition, key: pluginKey, plugin: pluginName })
    if (!validated.ok) return validated
    const blueprint: HermesAutomationBlueprint = { ...validated.value, key: namespaced, plugin: pluginName }
    if (blueprint.slots.every((s) => s.default !== undefined || s.optional === true)) {
      const dry = fillHermesBlueprint(blueprint, {})
      if (!dry.ok) return fail("hermes_blueprint_plugin_dry_fill_refused", `plugin blueprint '${namespaced}' fails its registration dry-fill: ${dry.error}`)
    }
    this.blueprints.set(namespaced, blueprint)
    return succeed(blueprint)
  }

  /** Forgiving name match (X04 seed): exact, prefix, substring. */
  resolveForgiving(name: string): HermesAutomationBlueprint[] {
    const query = name.trim().toLowerCase()
    if (query === "") return []
    const all = this.list()
    const exact = all.filter((b) => b.key.toLowerCase() === query)
    if (exact.length > 0) return exact
    const prefix = all.filter((b) => b.key.toLowerCase().startsWith(query))
    if (prefix.length > 0) return prefix
    return all.filter((b) => b.key.toLowerCase().includes(query))
  }
}

// ---------------------------------------------------------------------------
// Skill blueprints (B04)
// ---------------------------------------------------------------------------

export interface HermesSkillBlueprintSpec {
  schedule: string
  deliver?: string
  prompt?: string
  no_agent?: boolean
  model?: string
  provider?: string
  enabled_toolsets?: string[] | null
}

export function parseHermesSkillBlueprintBlock(frontmatter: unknown): HermesCronResult<HermesSkillBlueprintSpec> {
  if (!isRecord(frontmatter)) return fail("hermes_skill_blueprint_invalid", "skill frontmatter must be an object")
  let block: unknown = frontmatter["blueprint"]
  if (!isRecord(block)) {
    const metadata = isRecord(frontmatter["metadata"]) ? frontmatter["metadata"] : null
    const hermes = metadata !== null && isRecord(metadata["hermes"]) ? metadata["hermes"] : null
    block = hermes !== null ? hermes["blueprint"] : undefined
  }
  if (!isRecord(block)) return fail("hermes_skill_blueprint_absent", "no metadata.hermes.blueprint block in skill frontmatter")
  const schedule = typeof block["schedule"] === "string" ? (block["schedule"] as string).trim() : ""
  if (schedule === "") return fail("hermes_skill_blueprint_invalid", "skill blueprint requires a schedule; malformed block refused instead of silently no-op'ing")
  return succeed({
    schedule,
    ...(typeof block["deliver"] === "string" ? { deliver: block["deliver"] as string } : {}),
    ...(typeof block["prompt"] === "string" ? { prompt: block["prompt"] as string } : {}),
    ...(block["no_agent"] === true ? { no_agent: true } : {}),
    ...(typeof block["model"] === "string" ? { model: block["model"] as string } : {}),
    ...(typeof block["provider"] === "string" ? { provider: block["provider"] as string } : {}),
    ...(block["enabled_toolsets"] === null || Array.isArray(block["enabled_toolsets"]) ? { enabled_toolsets: (block["enabled_toolsets"] as string[] | null) ?? null } : {}),
  })
}

export function hermesSkillBlueprintToJobSpec(spec: HermesSkillBlueprintSpec, skillName: string): HermesCronCreateInput {
  return {
    schedule: spec.schedule,
    prompt: spec.prompt ?? "",
    skills: [skillName],
    ...(spec.deliver !== undefined ? { deliver: spec.deliver } : {}),
    ...(spec.no_agent === true ? { no_agent: true } : {}),
    ...(spec.model !== undefined ? { model: spec.model } : {}),
    ...(spec.provider !== undefined ? { provider: spec.provider } : {}),
    ...(spec.enabled_toolsets !== undefined ? { enabled_toolsets: spec.enabled_toolsets } : {}),
    name: skillName,
  } as HermesCronCreateInput
}

// ---------------------------------------------------------------------------
// Suggestions (B05) + curated catalog entries
// ---------------------------------------------------------------------------

export type HermesSuggestionSource = "catalog" | "blueprint" | "usage" | "integration"

export interface HermesSuggestion {
  key: string
  title: string
  description: string
  dedup_key: string
  source: HermesSuggestionSource
  job_spec: Record<string, unknown>
  state: "pending" | "accepted" | "dismissed"
  created_at: string
}

export const HERMES_SUGGESTIONS_MAX_PENDING = 5

export const HERMES_SUGGESTION_CATALOG: readonly HermesSuggestion[] = [
  {
    key: "daily-briefing",
    title: "Daily briefing",
    description: "Start each day with a digest at 8am.",
    dedup_key: "catalog:daily-briefing",
    source: "catalog",
    job_spec: { schedule: "0 8 * * *", prompt: "Summarize overnight changes, today's calendar highlights, and anything needing attention.", name: "Daily briefing" },
    state: "pending",
    created_at: "",
  },
  {
    key: "important-mail-monitor",
    title: "Important mail monitor",
    description: "Check classified mail every 30m and surface only urgent items.",
    dedup_key: "catalog:important-mail-monitor",
    source: "catalog",
    job_spec: { schedule: "every 30m", prompt: "Review the classifier output; brief me only on urgent items.", name: "Important mail monitor", monitor_url: "local://mail/classified" },
    state: "pending",
    created_at: "",
  },
  {
    key: "weekly-review",
    title: "Weekly review",
    description: "Sunday 6pm weekly review.",
    dedup_key: "catalog:weekly-review",
    source: "catalog",
    job_spec: { schedule: "0 18 * * 0", prompt: "Review this week: shipped work, open loops, and next week's priorities.", name: "Weekly review" },
    state: "pending",
    created_at: "",
  },
  {
    key: "standup",
    title: "Weekday standup",
    description: "Weekday 9am standup draft.",
    dedup_key: "catalog:standup",
    source: "catalog",
    job_spec: { schedule: "0 9 * * 1-5", prompt: "Draft today's standup from yesterday's completed work and today's plan.", name: "Standup" },
    state: "pending",
    created_at: "",
  },
]

export function hermesSuggestionsPath(store: HermesCronStore): string {
  return join(store.cronDir, "suggestions.json")
}

export function listHermesSuggestions(store: HermesCronStore): HermesSuggestion[] {
  const path = hermesSuggestionsPath(store)
  if (!existsSync(path)) return []
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown
    const rows = Array.isArray(parsed) ? parsed : isRecord(parsed) && Array.isArray(parsed["suggestions"]) ? (parsed["suggestions"] as unknown[]) : []
    return rows.filter(isRecord) as unknown as HermesSuggestion[]
  } catch {
    return []
  }
}

function saveHermesSuggestions(store: HermesCronStore, rows: HermesSuggestion[]): void {
  atomicWriteHermesCronJson(hermesSuggestionsPath(store), { suggestions: rows })
}

export function addHermesSuggestion(store: HermesCronStore, suggestion: Omit<HermesSuggestion, "state" | "created_at">, nowMs: number): HermesCronResult<HermesSuggestion> {
  const rows = listHermesSuggestions(store)
  if (rows.some((r) => r.dedup_key === suggestion.dedup_key && r.state === "dismissed")) {
    return fail("hermes_suggestion_dismissed_latched", `suggestion '${suggestion.dedup_key}' was dismissed and stays latched; it is never re-suggested`)
  }
  if (rows.some((r) => r.dedup_key === suggestion.dedup_key && r.state === "pending")) {
    return fail("hermes_suggestion_duplicate", `suggestion '${suggestion.dedup_key}' is already pending`)
  }
  const pending = rows.filter((r) => r.state === "pending").length
  if (pending >= HERMES_SUGGESTIONS_MAX_PENDING) {
    return fail("hermes_suggestions_cap_reached", `pending suggestion cap ${HERMES_SUGGESTIONS_MAX_PENDING} reached; nothing auto-schedules beyond consent`)
  }
  const row: HermesSuggestion = { ...suggestion, state: "pending", created_at: new Date(nowMs).toISOString() }
  rows.push(row)
  saveHermesSuggestions(store, rows)
  return succeed(row)
}

export function dismissHermesSuggestion(store: HermesCronStore, dedupKey: string): HermesCronResult<HermesSuggestion> {
  const rows = listHermesSuggestions(store)
  const row = rows.find((r) => r.dedup_key === dedupKey)
  if (row === undefined) return fail("hermes_suggestion_not_found", `no suggestion with dedup_key '${dedupKey}'`)
  row.state = "dismissed"
  saveHermesSuggestions(store, rows)
  return succeed(row)
}

export async function acceptHermesSuggestion(
  store: HermesCronStore,
  dedupKey: string,
): Promise<HermesCronResult<HermesCronJob>> {
  const rows = listHermesSuggestions(store)
  const row = rows.find((r) => r.dedup_key === dedupKey)
  if (row === undefined) return fail("hermes_suggestion_not_found", `no suggestion with dedup_key '${dedupKey}'`)
  if (row.state !== "pending") return fail("hermes_suggestion_not_pending", `suggestion '${dedupKey}' is ${row.state}; only pending suggestions accept`)
  const created = await store.createJob(row.job_spec as unknown as HermesCronCreateInput)
  if (!created.ok) return created
  row.state = "accepted"
  saveHermesSuggestions(store, rows)
  return created
}

// ---------------------------------------------------------------------------
// Classifier script (B06): proactive-monitor urgency filter
// ---------------------------------------------------------------------------

export const HERMES_CLASSIFIER_SCRIPT_TEXT = `#!/usr/bin/env python3\n"""Proactive-monitor classifier: JSON candidates in, urgent items out."""\nimport json, sys\n\ndef main():\n    data = json.load(sys.stdin)\n    items = data if isinstance(data, list) else data.get("items", [])\n    urgent = [i for i in items if float(i.get("urgency", 0)) >= 0.8 or i.get("urgent") is True]\n    json.dump({"items": urgent}, sys.stdout)\n\nif __name__ == "__main__":\n    main()\n`

export interface HermesMonitorCandidate {
  title?: string
  urgency?: number
  urgent?: boolean
  importance?: number
  [key: string]: unknown
}

const URGENT_KEYWORDS = ["urgent", "asap", "outage", "security", "billing failed", "deadline today", "production down"]

export function selectUrgentHermesMonitorItems(candidates: readonly HermesMonitorCandidate[]): HermesMonitorCandidate[] {
  return candidates.filter((item) => {
    if (item.urgent === true) return true
    if (typeof item.urgency === "number" && item.urgency >= 0.8) return true
    if (typeof item.importance === "number" && item.importance >= 0.9) return true
    const title = typeof item.title === "string" ? item.title.toLowerCase() : ""
    return URGENT_KEYWORDS.some((kw) => title.includes(kw))
  })
}

// ---------------------------------------------------------------------------
// Instantiation (B01): blueprint -> ordinary cron job via the cron store dep
// ---------------------------------------------------------------------------

export const HERMES_BLUEPRINT_CRON_STORE_DEP = "cronStore" as const

export interface HermesBlueprintInstantiateDeps {
  cronStore?: HermesCronStore
  catalog?: HermesBlueprintCatalog
}

export async function instantiateHermesBlueprint(
  keyOrBlueprint: string | HermesAutomationBlueprint,
  values: Record<string, unknown>,
  deps: HermesBlueprintInstantiateDeps,
): Promise<HermesCronResult<HermesCronJob>> {
  if (deps.cronStore === undefined) {
    return fail("hermes_blueprint_cron_store_missing", `instantiating a blueprint requires the injected dep '${HERMES_BLUEPRINT_CRON_STORE_DEP}'; refused instead of holding a second job engine`, HERMES_BLUEPRINT_CRON_STORE_DEP)
  }
  const catalog = deps.catalog ?? new HermesBlueprintCatalog()
  const blueprint = typeof keyOrBlueprint === "string" ? catalog.get(keyOrBlueprint) : keyOrBlueprint
  if (blueprint === null || blueprint === undefined) {
    return fail("hermes_blueprint_not_found", `no blueprint '${String(keyOrBlueprint)}' in the catalog`)
  }
  const filled = fillHermesBlueprint(blueprint, values)
  if (!filled.ok) return filled
  const createInput = {
    name: typeof values["name"] === "string" ? (values["name"] as string) : blueprint.title,
    schedule: filled.value.schedule,
    prompt: filled.value.prompt,
    deliver: filled.value.deliver,
    ...(blueprint.skills !== undefined && blueprint.skills.length > 0 ? { skills: [...blueprint.skills] } : {}),
    ...(blueprint.no_agent === true ? { no_agent: true } : {}),
    ...(blueprint.monitor_script !== undefined ? { monitor_script: blueprint.monitor_script } : {}),
    ...(blueprint.enabled_toolsets !== undefined ? { enabled_toolsets: blueprint.enabled_toolsets } : {}),
  } as HermesCronCreateInput
  return deps.cronStore.createJob(createInput)
}

// ---------------------------------------------------------------------------
// MicroFeature: hermes-blueprints
// ---------------------------------------------------------------------------

export function parseHermesBlueprintsConfig(input: unknown): Record<string, unknown> {
  if (input !== null && typeof input === "object" && !Array.isArray(input)) {
    return input as Record<string, unknown>
  }
  return {}
}

export interface HermesBlueprintsFeatureDeps extends HermesBlueprintInstantiateDeps {
  profileHome?: string
  dataDir?: string
  storeOpts?: ConstructorParameters<typeof HermesCronStore>[1]
}

export function createHermesBlueprintsFeature(deps: HermesBlueprintsFeatureDeps = {}): MicroFeature<Record<string, unknown>> {
  return defineFeature<Record<string, unknown>>({
    name: "hermes-blueprints",
    apiVersion: 1,
    provides: ["hermes-blueprints"],
    configSchema: { parse: parseHermesBlueprintsConfig },
    init(ctx: FeatureContext<Record<string, unknown>>) {
      const home = deps.profileHome ?? join(deps.dataDir ?? ctx.paths.dataDir, "hermes")
      const catalog = deps.catalog ?? new HermesBlueprintCatalog()
      const cronStore = deps.cronStore ?? new HermesCronStore(home, deps.storeOpts)
      const service = {
        catalog,
        instantiate: (key: string | HermesAutomationBlueprint, values: Record<string, unknown>) =>
          instantiateHermesBlueprint(key, values, { cronStore, catalog }),
        fill: (blueprint: HermesAutomationBlueprint, values: Record<string, unknown>) => fillHermesBlueprint(blueprint, values),
        cronStore,
      }
      ctx.services.set("hermes-blueprints", service)
      ctx.log("hermes-blueprints ready", { profileHome: home, blueprints: catalog.list().length })
      return {}
    },
  })
}
