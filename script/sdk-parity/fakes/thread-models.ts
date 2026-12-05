export const MODELS = [
  { provider: "openai", id: "m-0" },
  { provider: "anthropic", id: "m-1" },
  { provider: "google", id: "m-2" },
] as const
export const LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const
export function modelOf(value: string) {
  const slash = value.indexOf("/")
  return { provider: value.slice(0, slash), id: value.slice(slash + 1) }
}
