import { readFileSync } from "node:fs"
import { join } from "node:path"
import { sharedSkillsRootPath } from "@oh-my-opencode/shared-skills"
import { parseFrontmatter } from "@oh-my-opencode/utils/frontmatter"

type SkillFileReader = (path: string, encoding: "utf8") => string

export function createSharedSkillTemplateLoader(
  readFile: SkillFileReader = readFileSync,
  skillsRootPath: string = sharedSkillsRootPath(),
): (skillName: string) => string {
  const cache = new Map<string, string>()
  return (skillName) => {
    const cached = cache.get(skillName)
    if (cached !== undefined) return cached
    try {
      const { body } = parseFrontmatter(readFile(join(skillsRootPath, skillName, "SKILL.md"), "utf8"))
      cache.set(skillName, body)
      return body
    } catch (error) {
      if (!(error instanceof Error && Reflect.get(error, "code") === "ENOENT")) {
        throw error
      }
      throw error
    }
  }
}
let loadSharedSkillTemplateFromDisk: ((skillName: string) => string) | undefined
export function loadSharedSkillTemplate(skillName: string): string {
  loadSharedSkillTemplateFromDisk ??= createSharedSkillTemplateLoader()
  return loadSharedSkillTemplateFromDisk(skillName)
}
