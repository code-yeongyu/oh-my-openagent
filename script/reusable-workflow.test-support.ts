import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { z } from "zod"

const WORKFLOWS_DIR = join(import.meta.dir, "..", ".github", "workflows")
const LOCAL_WORKFLOW = "./.github/workflows/"

const job = z.object({
  uses: z.string().optional(),
  secrets: z.unknown().optional(),
  permissions: z.unknown().optional(),
})
const workflow = z.object({ jobs: z.record(z.string(), job), permissions: z.unknown().optional() })

export function readWorkflow(file: string): string {
  return readFileSync(join(WORKFLOWS_DIR, file), "utf8")
}

export function loadWorkflow(file: string) {
  return workflow.parse(Bun.YAML.parse(readWorkflow(file)))
}

export const workflowFiles = readdirSync(WORKFLOWS_DIR).filter(
  (file) => file.endsWith(".yml") || file.endsWith(".yaml"),
)

export const calls = workflowFiles.flatMap((file) => {
  const caller = loadWorkflow(file)
  return Object.entries(caller.jobs).flatMap(([name, definition]) => {
    if (!definition.uses?.startsWith(LOCAL_WORKFLOW)) return []
    return [
      {
        caller: `${file}/${name}`,
        callee: definition.uses.slice(LOCAL_WORKFLOW.length),
        passed: definition.secrets,
        permissions: definition.permissions,
        defaults: caller.permissions,
      },
    ]
  })
})
