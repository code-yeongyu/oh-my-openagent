import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync } from "node:fs"
import { join } from "node:path"
import { assertSafeSegment } from "./paths"

/**
 * Local "VM" allocation. Each crew thread gets an isolated git
 * worktree (its own checkout, so edits never collide). Nested
 * subagents default to sharing their parent crew worktree; an
 * isolated allocation is made only on explicit request. The blind
 * verifier always receives a fresh worktree, never the finder's.
 */
export type WorktreeAllocation = {
  readonly threadId: string
  readonly path: string
  readonly isolated: boolean
}

function isGitRepo(dir: string): boolean {
  try {
    execFileSync("git", ["-C", dir, "rev-parse", "--git-dir"], { stdio: "ignore" })
    return true
  } catch {
    return false
  }
}

function uniqueDir(base: string): string {
  let candidate = base
  let n = 2
  while (existsSync(candidate)) {
    candidate = `${base}-${n}`
    n += 1
  }
  return candidate
}

export class SwarmWorktrees {
  readonly projectRoot: string
  readonly swarmRoot: string

  constructor(args: { readonly projectRoot: string; readonly swarmRoot: string }) {
    this.projectRoot = args.projectRoot
    this.swarmRoot = args.swarmRoot
    mkdirSync(join(this.swarmRoot, "worktrees"), { recursive: true })
  }

  private allocate(threadId: string): string {
    assertSafeSegment(threadId, "threadId")
    const dir = uniqueDir(join(this.swarmRoot, "worktrees", threadId))
    if (isGitRepo(this.projectRoot)) {
      execFileSync("git", ["-C", this.projectRoot, "worktree", "add", "--detach", dir], { stdio: "pipe" })
    } else {
      mkdirSync(dir, { recursive: true })
    }
    return dir
  }

  /** Shared by default (93% of nested subagents share the parent VM); isolated only on request. */
  ensureThreadWorktree(args: {
    readonly threadId: string
    readonly parentWorktreePath?: string | null
    readonly isolated?: boolean
  }): WorktreeAllocation {
    if (!args.isolated && args.parentWorktreePath) {
      return { threadId: args.threadId, path: args.parentWorktreePath, isolated: false }
    }
    return { threadId: args.threadId, path: this.allocate(args.threadId), isolated: true }
  }

  /** Verifier always gets a fresh worktree, distinct from every finder tree. */
  ensureVerifierWorktree(verifierThreadId: string): WorktreeAllocation {
    return { threadId: verifierThreadId, path: this.allocate(verifierThreadId), isolated: true }
  }
}
