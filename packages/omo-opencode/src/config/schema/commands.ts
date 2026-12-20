import { z } from "zod"

export const BuiltinCommandNameSchema = z.enum([
  "swarm",
  "goal",
  "refactor",
  "ulw-execute",
  "stop-continuation",
  "remove-ai-slops",
  "hyperplan",
])

export type BuiltinCommandName = z.infer<typeof BuiltinCommandNameSchema>
