import { spawnSync } from "node:child_process"

const usage = spawnSync("git", ["merge-tree", "-h"], { encoding: "utf8" })
const builtins = spawnSync("git", ["--list-cmds=builtins"], { encoding: "utf8" })
if (usage.error || builtins.error) throw usage.error ?? builtins.error

const detached = !(usage.stdout + usage.stderr).includes("--write-tree")
const shellHook = !builtins.stdout.split(/\s+/).includes("hook")

// The parent gets a control merge-tree, worktree add/remove, and possibly a hook probe and invocation.
export const extraParentSteps = (detached ? 3 : 0) + (shellHook ? 2 : 0)
// Across both worktrees, exercise the control as well as add, merge, write-tree and remove.
export const extraPreviewWrites = detached ? 5 : 0
