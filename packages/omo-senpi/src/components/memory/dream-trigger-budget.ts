import { createNodeGitExec } from "@oh-my-opencode/memory-core"

export async function systemTreeId(repo: string, revision: string): Promise<string | undefined> {
  const result = await createNodeGitExec().run(["ls-tree", "-d", revision, "--", "system"], {
    cwd: repo,
    timeoutMs: 5_000,
  })
  if (result.code !== 0) throw new Error(result.stderr)
  if (!result.stdout) return undefined
  const tree = /^040000 tree ([0-9a-f]+)\tsystem\n?$/.exec(result.stdout)?.[1]
  if (tree === undefined) throw new Error("Invalid system tree entry")
  return tree
}
