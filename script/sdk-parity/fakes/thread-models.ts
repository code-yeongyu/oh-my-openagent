export const MODELS = [
  { provider: "openai", id: "m-0" },
  { provider: "anthropic", id: "m-1" },
  { provider: "google", id: "m-2" },
] as const
export const LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const
/** A `get_state` answer from the table's shape (#14939): models as `provider/id`, a held switch as `pendingModelSwitch`. */
export function engineState(state: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const { turn: _turn, ...rest } = state
  const engineModel = (model: unknown): unknown => (typeof model === "string" ? modelOf(model) : model)
  return {
    ...rest,
    ...(state["model"] === undefined ? {} : { model: engineModel(state["model"]) }),
    ...(state["pendingModelSwitch"] === undefined
      ? {}
      : { pendingModelSwitch: engineModel(state["pendingModelSwitch"]) }),
  }
}
export function modelOf(value: string) {
  const slash = value.indexOf("/")
  return { provider: value.slice(0, slash), id: value.slice(slash + 1) }
}
