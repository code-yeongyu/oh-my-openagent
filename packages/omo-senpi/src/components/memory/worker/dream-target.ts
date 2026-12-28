import { isAbsolute, relative, resolve, sep } from "node:path"

export function resolveDreamTarget(worktree: string, targetDoc: string): string {
  if (isAbsolute(targetDoc) || /^[a-zA-Z]:[\\/]/.test(targetDoc) || !targetDoc.endsWith(".md")) {
    throw new TypeError("dream target must be a memory-repo-relative .md document")
  }
  const target = resolve(worktree, targetDoc)
  const confined = relative(resolve(worktree), target)
  if (
    !confined ||
    confined === ".." ||
    confined.startsWith(`..${sep}`) ||
    isAbsolute(confined) ||
    confined.split(sep).includes(".git")
  ) {
    throw new TypeError("dream target escapes the memory worktree")
  }
  return target
}
