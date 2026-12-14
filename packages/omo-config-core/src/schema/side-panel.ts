import * as z from "zod"

/** Either a fixed column count or a percentage of the terminal width; wider than half the screen is not a sidebar. */
const OmoSidePanelWidthSchema = z.union([z.number().int().min(24).max(160), z.string().regex(/^(?:1\d|[2-4]\d|50)%$/)])

const OmoSidePanelSectionsShape = {
  /** Session header: model, elapsed time, cost, token total. */
  session: z.boolean(),
  /** The session's registered goal: objective, status, elapsed, spend and continuation count. */
  goal: z.boolean(),
  /** Context window split: tool definitions, system prompt, skills, conversation. */
  context: z.boolean(),
  /**
   * Subscription usage bars for the serving account. Off by default: it is the only section that
   * reads OAuth credentials and leaves the machine (the providers' usage endpoints).
   */
  usage: z.boolean(),
  /** Delegated children with live status and timers. */
  agents: z.boolean(),
  /** Recent tool activity. */
  tools: z.boolean(),
  mcp: z.boolean(),
  skills: z.boolean(),
  tokens: z.boolean(),
  todos: z.boolean(),
  diagnostics: z.boolean(),
  /** Files changed according to git status. */
  files: z.boolean(),
  /** Memory identity and reflection backlog. */
  memory: z.boolean(),
}

export const OmoSidePanelSectionsLayerSchema = z.object(OmoSidePanelSectionsShape).partial().strict()

export const OmoSidePanelSectionsSchema = OmoSidePanelSectionsLayerSchema.extend({
  session: z.boolean().default(true),
  goal: z.boolean().default(true),
  context: z.boolean().default(true),
  usage: z.boolean().default(false),
  agents: z.boolean().default(true),
  tools: z.boolean().default(false),
  mcp: z.boolean().default(true),
  skills: z.boolean().default(true),
  tokens: z.boolean().default(true),
  todos: z.boolean().default(true),
  diagnostics: z.boolean().default(true),
  files: z.boolean().default(false),
  memory: z.boolean().default(true),
}).strict()

const OmoSidePanelSettingsShape = {
  /** Render the side panel (default: false). It rearranges the whole screen, so it is opt-in. */
  enabled: z.boolean(),
  /** Panel width as a column count or a percentage of the terminal width (default: "24%"). */
  width: OmoSidePanelWidthSchema,
  /** Terminals narrower than this keep the classic single-column layout (default: 120). */
  min_columns: z.number().int().min(60).max(400),
  /** Paint file and subagent rows as clickable links (default: true). */
  clickable: z.boolean(),
  /**
   * Retired: senpi now polls subscription usage itself on the provider's cadence (senpi#3684), so this
   * value is ignored. Still accepted so an existing omo.json keeps loading under the strict schema.
   */
  usage_poll_seconds: z.number().int().min(60).max(3600),
  /** Per-section switches. Every section except `usage` is on while the panel is on. */
  sections: OmoSidePanelSectionsLayerSchema,
}

export const OmoSidePanelSettingsLayerSchema = z.object(OmoSidePanelSettingsShape).partial().strict()

export const OmoSidePanelSettingsSchema = OmoSidePanelSettingsLayerSchema.extend({
  enabled: z.boolean().default(true),
  width: OmoSidePanelWidthSchema.default("24%"),
  min_columns: z.number().int().min(40).max(400).default(80),
  clickable: z.boolean().default(true),
  usage_poll_seconds: z.number().int().min(60).max(3600).default(150),
  sections: OmoSidePanelSectionsSchema.default({
    session: true,
    goal: true,
    context: true,
    usage: false,
    agents: true,
    tools: false,
    mcp: true,
    skills: true,
    tokens: true,
    todos: true,
    diagnostics: true,
    files: false,
    memory: true,
  }),
}).strict()

export type OmoSidePanelSettings = z.infer<typeof OmoSidePanelSettingsSchema>
export type OmoSidePanelSettingsLayer = z.infer<typeof OmoSidePanelSettingsLayerSchema>
export type OmoSidePanelSections = z.infer<typeof OmoSidePanelSectionsSchema>

export interface OmoSidePanelConfigView {
  readonly side_panel?: OmoSidePanelSettingsLayer
}

/**
 * Resolve the effective side-panel settings. The block is parsed through the full schema even when
 * present, because a caller may hand over a partial layer (`{ enabled: true }`) rather than the
 * loader's defaulted view; parsing an already-defaulted block is a no-op.
 */
export function resolveOmoSidePanelSettings(config: OmoSidePanelConfigView): OmoSidePanelSettings {
  return OmoSidePanelSettingsSchema.parse(config.side_panel ?? {})
}
