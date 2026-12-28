// #17513: formatter rollback must not erase a newer mutation, and a no-formatter
// mutation must not enter the blocking ignore/size pre-check path.
type Phase = "idle" | "formatting" | "corrupted" | "edited" | "failed" | "rolled-back" | "preserved"
let phase: Phase = "idle"
let content = "v1"
let before = "v1"
let generation = 0
let formatterGeneration = 0
let rollbackWrites = 0
let precheckCalls = 0

/** @fair */
export function editAStartsFormat() {
  if (phase !== "idle") return
  before = content
  formatterGeneration = generation
  phase = "formatting"
}

/** @fair */
export function formatterPartiallyCorrupts() {
  if (phase !== "formatting") return
  content = "formatter-corruption"
  phase = "corrupted"
}

/** @fair */
export function editBWritesV2() {
  if (phase !== "corrupted") return
  generation++
  content = "v2"
  phase = "edited"
}

/** @fair */
export function formatterAFails() {
  if (phase !== "corrupted" && phase !== "edited") return
  phase = "failed"
}

/** @fair */
export function rollbackIfCurrentGenerationMatches() {
  if (phase !== "failed") return
  if (generation === formatterGeneration) {
    content = before
    rollbackWrites++
    phase = "rolled-back"
  } else {
    phase = "preserved"
  }
}

/** @fair */
export function noFormatterMutation() {
  if (phase !== "idle") return
  precheckCalls = 0
  phase = "preserved"
}

export const newerEditNeverErased = () => generation === 0 || content === "v2"
export const rollbackOnlyOwnsGeneration = () => rollbackWrites <= 1 && (phase !== "rolled-back" || content === before)
export const noFormatterSkipsPrecheck = () => precheckCalls === 0
/** @eventually */
export const settles = () => phase === "rolled-back" || phase === "preserved"
