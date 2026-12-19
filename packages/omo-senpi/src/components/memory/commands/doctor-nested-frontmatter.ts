import { redactSecretLikeMaterial } from "@oh-my-opencode/memory-core"

import type { DoctorCheck } from "./doctor-checks"

const MAX_PATH_CHARS = 120

export const MAX_NESTED_FRONTMATTER_SAMPLES = 3

function displayPath(path: string): string {
  const safe = redactSecretLikeMaterial(path).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, "?")
  return Array.from(safe).slice(0, MAX_PATH_CHARS).join("")
}

export function formatNestedFrontmatterCheck(total: number, paths: readonly string[]): DoctorCheck | undefined {
  if (total === 0) return undefined
  const examples = paths.slice(0, MAX_NESTED_FRONTMATTER_SAMPLES).map(displayPath)
  const more = total > examples.length ? `; +${total - examples.length} more` : ""
  return {
    name: "frontmatter:nested",
    level: "warn",
    detail: `${total} possible nested frontmatter file${total === 1 ? "" : "s"}: ${examples.join("; ")}${more}`,
  }
}
