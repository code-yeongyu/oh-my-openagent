/** The 5.1 agent session markers, by presence with any value, empty included; never a prefix match. */
const AGENT_MARKERS = ["PI_CODING_AGENT", "AI_AGENT", "CI"] as const

export const agentMarkerSet = (env: Readonly<Record<string, string | undefined>>): boolean =>
  AGENT_MARKERS.some((name) => Object.hasOwn(env, name))
