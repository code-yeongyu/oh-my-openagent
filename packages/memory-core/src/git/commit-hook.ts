import type { GitExecResult } from "./exec"

export async function runCommitHook(
  run: (args: string[]) => Promise<GitExecResult>,
  ...[hook, path]: ["pre-commit" | "post-commit"] | ["commit-msg", string]
) {
  const result = await run(["hook", "run", "--ignore-missing", hook, ...(path === undefined ? [] : ["--", path])])
  if (result.code === 0) return result
  // A real veto must never be retried. Only fall back when Git has no hook command.
  const commands = await run(["--list-cmds=builtins"])
  if (commands.code !== 0 || commands.stdout.split(/\s+/).includes("hook")) return result

  // Let Git supply the shell, repository root, hooksPath and index. Pass the filename as data.
  const name = "omo-" + hook
  const alias = `alias.${name}=!f() { set -e; hook=$(git rev-parse --git-path hooks/${hook}); if test -x "$hook"; then "$hook" "$@"; fi; }; f`
  return run(["-c", alias, name, ...(path === undefined ? [] : [path])])
}
