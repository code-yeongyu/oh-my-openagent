// The watcher's heads port (#15542): reads the dev tip with one `git ls-remote` per tick (no GitHub API call), and lists
// every first-parent commit that landed since the last seen tip from a blob-less bare mirror, so two merges between
// ticks are both queued. Extra heads (a probe branch commit) arrive as lines in <stateDir>/requests.
import { existsSync, readFileSync, renameSync, rmSync } from "node:fs"
import { join } from "node:path"

const shaPattern = /^[0-9a-f]{40}$/

export interface GitHeadsOptions {
  readonly remote: string
  readonly branch: string
  readonly stateDir: string
}

async function git(args: readonly string[], cwd?: string): Promise<{ readonly code: number; readonly out: string }> {
  const child = Bun.spawn(["git", ...args], {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    stdout: "pipe",
    stderr: "pipe",
  })
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  if (code !== 0 && code !== 1) throw new Error(`git ${args.join(" ")}: exit ${code}: ${err.slice(-400)}`)
  return { code, out: out.trim() }
}

function parseRequests(text: string): readonly string[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => shaPattern.test(line))
}

export function createGitHeads(options: GitHeadsOptions) {
  const mirror = join(options.stateDir, "mirror.git")
  const requests = join(options.stateDir, "requests")
  const taking = join(options.stateDir, "requests.taking")

  async function mirrorAt(head: string) {
    if (!existsSync(mirror)) await git(["clone", "--quiet", "--bare", "--filter=blob:none", options.remote, mirror])
    if ((await git(["cat-file", "-e", `${head}^{commit}`], mirror)).code === 0) return
    await git(["fetch", "--quiet", "origin", `+refs/heads/${options.branch}:refs/heads/${options.branch}`], mirror)
  }

  return {
    async landedSince(lastSeen: string | null) {
      const listed = await git(["ls-remote", options.remote, `refs/heads/${options.branch}`])
      const head = listed.out.split(/\s/)[0] ?? ""
      if (!shaPattern.test(head)) throw new Error(`ls-remote returned no ${options.branch} tip`)
      if (head === lastSeen) return { head, landed: [] }
      if (lastSeen === null) return { head, landed: [head] }
      await mirrorAt(head)
      const ancestor = await git(["merge-base", "--is-ancestor", lastSeen, head], mirror)
      if (ancestor.code !== 0) return { head, landed: [head] }
      const range = await git(["rev-list", "--first-parent", "--reverse", `${lastSeen}..${head}`], mirror)
      return { head, landed: range.out.split("\n").filter((sha) => shaPattern.test(sha)) }
    },
    async takeRequests() {
      if (existsSync(requests) && !existsSync(taking)) renameSync(requests, taking)
      return existsSync(taking) ? parseRequests(readFileSync(taking, "utf8")) : []
    },
    async ackRequests() {
      rmSync(taking, { force: true })
    },
  }
}
