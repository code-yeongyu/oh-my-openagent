// The watcher's statuses and logs ports (#15542). Both run the gh CLI, which reads its own stored login: the token never
// enters this process's argv, environment, logs or state file.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { DesiredStatus } from "./queue.ts"

const statusContext = "dev-postmerge/linux"

async function gh(args: readonly string[]): Promise<string> {
  const child = Bun.spawn(["gh", ...args], { stdout: "pipe", stderr: "pipe", stdin: "ignore" })
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  if (code !== 0) throw new Error(`gh ${args[0]} ${args[1] ?? ""}: exit ${code}: ${err.slice(-400)}`)
  return out.trim()
}

export function statusArgs(repo: string, status: DesiredStatus): readonly string[] {
  return [
    "api",
    "--method",
    "POST",
    `repos/${repo}/statuses/${status.sha}`,
    "-f",
    `state=${status.state}`,
    "-f",
    `context=${statusContext}`,
    "-f",
    `description=${status.description.slice(0, 140)}`,
    ...(status.targetUrl === null ? [] : ["-f", `target_url=${status.targetUrl}`]),
    "--silent",
  ]
}

export function createGithubPorts(repo: string) {
  return {
    statuses: {
      async post(status: DesiredStatus) {
        await gh(statusArgs(repo, status))
      },
    },
    logs: {
      async publish(sha: string, summary: string): Promise<string> {
        const dir = mkdtempSync(join(tmpdir(), "omo-postmerge-"))
        try {
          const file = join(dir, `dev-postmerge-linux-${sha.slice(0, 12)}.md`)
          writeFileSync(file, `# ${statusContext} at ${repo}@${sha}\n\n${summary}\n`, { mode: 0o600 })
          return await gh(["gist", "create", "--desc", `${statusContext} ${repo}@${sha}`, file])
        } finally {
          rmSync(dir, { recursive: true, force: true })
        }
      },
    },
  }
}
