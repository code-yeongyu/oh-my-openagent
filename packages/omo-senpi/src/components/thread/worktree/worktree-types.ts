// A thread's worktree as its results name it, apart from the module that makes one, so a type-only reader reaches no
// git or contract machinery (#15641).

export type WorktreeRequest = { readonly branch?: string; readonly base?: string }
export type ThreadWorktree = {
  readonly path: string
  readonly branch: string
  /** The commit the branch starts at. */
  readonly base: string
  readonly repository: string
  /** Another device's short-lived worktree session that would not close (`remote-worktree.ts`); absent when it closed. */
  readonly setup_session_left_open?: string
}
