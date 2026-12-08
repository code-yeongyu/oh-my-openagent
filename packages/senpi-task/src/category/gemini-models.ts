function modelNameOf(model: string): string {
  const leaf = model.includes("/") ? (model.split("/").pop() ?? model) : model
  return leaf.toLowerCase().replace(/\s+/g, "-")
}

/** Match Gemini 4 family model IDs across provider prefixes and orchestrator aliases. */
export function isGemini4FamilyModel(model: string | undefined): boolean {
  if (!model) return false
  const leaf = modelNameOf(model)
  return (
    /(?:^|[.:_-])gemini[._-]?4[._-](?:neon|carbon|hydrogen|arg(?:on))(?:$|[.:_-])/.test(leaf) ||
    /(?:^|[.:_-])gemini[._-]?pro[._-]orchestrator(?:$|[.:_-])/.test(leaf) ||
    leaf.includes("orchestrator-(neon)") ||
    leaf.includes("orchestrator-(carbon)") ||
    leaf.includes("orchestrator-(argon)")
  )
}

/** Match Gemini 4 Hydrogen specifically for low-latency fast-path tuning. */
export function isGemini4HydrogenModel(model: string | undefined): boolean {
  if (!isGemini4FamilyModel(model) || !model) return false
  return modelNameOf(model).includes("hydrogen")
}
