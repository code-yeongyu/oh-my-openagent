import { isPlainRecord } from "@oh-my-opencode/utils/record-type-guard"

/**
 * What a project's file may say about keys that start a program, set its environment, reach a session from outside or
 * hold a protection: only the listed values, which switch something off or keep a protection on. Everything else about
 * them comes from the user's own files.
 */
const PROJECT_VALUES: Readonly<Record<string, Readonly<Record<string, readonly unknown[]>>>> = {
  computer: {
    enabled: [false],
    engine_path: [],
    stop_hotkey: [],
    allow_host_relay_only_stop: [false],
    macos_canary: ["session"],
    audit_log: [],
    intervention: ["pause"],
  },
  openclaw: { enabled: [false], gateways: [], hooks: [], replyListener: [] },
  git_master: { git_env_prefix: [] },
  monitor: { enabled: [false], allowed_commands: [] },
  device_service: { enabled: [false] },
  memory: { sync: [false] },
  model_capabilities: { source_url: [] },
  claude_code: {
    mcp: [false],
    commands: [false],
    skills: [false],
    agents: [false],
    hooks: [false],
    plugins: [false],
    plugins_override: [false],
  },
}

type ReadonlyDocument = Readonly<Record<string, unknown>>
type Kept = { readonly document: Record<string, unknown>; readonly dropped: readonly string[] }

/** The document of a project's file without what only the user may set, in every harness block and profile. */
export function dropUserOnlyKeys(document: ReadonlyDocument, prefix = ""): Kept {
  const result: Record<string, unknown> = {}
  const dropped: string[] = []
  for (const [name, value] of Object.entries(document)) {
    const path = `${prefix}${name}`
    const rules = Object.hasOwn(PROJECT_VALUES, name) ? PROJECT_VALUES[name] : undefined
    if (!isPlainRecord(value)) result[name] = value
    else if (rules !== undefined) {
      const permitted = (key: string) => (Object.hasOwn(rules, key) ? rules[key] : undefined)
      const section = keepPermitted(value, permitted, `${path}.`)
      const agents = name === "memory" ? section.document["agents"] : undefined
      if (isPlainRecord(agents))
        section.document["agents"] = Object.fromEntries(
          Object.entries(agents).map(([agent, override]) => {
            if (!isPlainRecord(override)) return [agent, override]
            const kept = keepPermitted(override, permitted, `${path}.agents.${agent}.`)
            dropped.push(...kept.dropped)
            return [agent, kept.document]
          }),
        )
      dropped.push(...section.dropped)
      // A section with nothing left says nothing: an empty one could still replace the user's.
      if (section.dropped.length === 0 || Object.keys(section.document).length > 0) result[name] = section.document
    } else if (name === "profiles") {
      const profiles: Record<string, unknown> = {}
      for (const [profile, view] of Object.entries(value)) {
        const kept = isPlainRecord(view) ? dropUserOnlyKeys(view, `${path}.${profile}.`) : undefined
        profiles[profile] = kept?.document ?? view
        dropped.push(...(kept?.dropped ?? []))
      }
      result[name] = profiles
    } else if (name.startsWith("[") && name.endsWith("]")) {
      const kept = dropUserOnlyKeys(value, `${path}.`)
      result[name] = kept.document
      dropped.push(...kept.dropped)
    } else result[name] = value
  }
  return { document: result, dropped }
}

function keepPermitted(
  section: ReadonlyDocument,
  permittedFor: (key: string) => readonly unknown[] | undefined,
  prefix: string,
): Kept {
  const document: Record<string, unknown> = {}
  const dropped: string[] = []
  for (const [key, value] of Object.entries(section)) {
    const permitted = permittedFor(key)
    if (permitted === undefined || permitted.includes(value)) document[key] = value
    else if (permitted.length > 0 && isPlainRecord(value)) {
      const entries = keepPermitted(value, () => permitted, `${prefix}${key}.`)
      document[key] = entries.document
      dropped.push(...entries.dropped)
    } else dropped.push(`${prefix}${key}`)
  }
  return { document, dropped }
}
