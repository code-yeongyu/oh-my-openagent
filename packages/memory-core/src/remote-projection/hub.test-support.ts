import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { GitMemoryRepo } from "../git"
import type { ProjectionHub } from "./project"

export const author = { agentId: "hub-agent", authorName: "Hub Agent", authorEmail: "hub@example.test" }

export const note = (description: string, body: string): string => `---\ndescription: ${description}\n---\n${body}\n`

export const SECRET_BODY = "people-card-body-that-must-never-leave-the-hub"

export const SEED: Readonly<Record<string, string>> = {
  "system/persona.md": note("Persona", "I am the hub agent."),
  "system/project/conventions.md": note("Conventions", "Use merge commits."),
  "system/human.md": note("Human", SECRET_BODY),
  "people/ann/card.md": note("Ann", SECRET_BODY),
  "reference/notes.md": note("Notes", `reference-${SECRET_BODY}`),
}

export function createHubHarness() {
  const roots: string[] = []

  async function hub(seed: Readonly<Record<string, string>> = SEED): Promise<ProjectionHub & { dir: string }> {
    const root = await mkdtemp(join(tmpdir(), "memory-remote-projection-"))
    roots.push(root)
    const dir = join(root, "repo")
    const repo = new GitMemoryRepo({ dir, agentId: author.agentId })
    await repo.init({ authorName: author.authorName })
    for (const [path, content] of Object.entries(seed)) {
      await mkdir(dirname(join(dir, path)), { recursive: true })
      await writeFile(join(dir, path), content)
    }
    if (Object.keys(seed).length > 0) await repo.commitWrite(Object.keys(seed), "seed", author)
    return { dir, repo, author, lock: async (_domain, operation) => operation() }
  }

  async function commit(target: ProjectionHub & { dir: string }, path: string, content: string): Promise<void> {
    await mkdir(dirname(join(target.dir, path)), { recursive: true })
    await writeFile(join(target.dir, path), content)
    await target.repo.commitWrite([path], `edit ${path}`, author)
  }

  async function cleanup(): Promise<void> {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
  }

  return { hub, commit, cleanup }
}
