function modelNameOf(model: string): string {
  const leaf = model.includes("/") ? (model.split("/").pop() ?? model) : model
  return leaf.toLowerCase().replace(/\s+/g, "-")
}

/** Match Gemini 4 family model IDs across provider prefixes and bounded orchestrator aliases. */
export function isGemini4FamilyModel(model: string | undefined): boolean {
  if (!model) return false
  const leaf = modelNameOf(model)
  return (
    /(?:^|:)gemini[._-]?4[._-](?:neon|carbon|hydrogen|argon)(?:$|[.:_-])/.test(leaf) ||
    /(?:^|:)gemini[._-]?pro[._-]orchestrator(?:[._-](?:neon|carbon|argon))?(?:[._-](?:low|medium|high|xhigh))?$/.test(
      leaf,
    ) ||
    /^orchestrator-\((?:neon|carbon|argon)\)(?:-\((?:low|medium|high|xhigh|extra)\))?$/.test(leaf)
  )
}

/** Match Gemini 4 Hydrogen specifically for low-latency fast-path tuning. */
export function isGemini4HydrogenModel(model: string | undefined): boolean {
  if (!model) return false
  return /(?:^|:)gemini[._-]?4[._-]hydrogen(?:$|[.:_-])/.test(modelNameOf(model))
}
