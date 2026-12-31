import type { GitExec } from "./exec"

const ID = "[0-9a-f]{40}"
const RANGE = `${ID}\\.\\.${ID}`
/**
 * Reads whose answer depends only on the objects their arguments name by full id, spelled as the callers spell them.
 * Anything else runs every time: above all a read of `HEAD`, of the index or of the worktree.
 */
const OBJECT_READS = [
  `ls-tree -r -z --full-tree ${ID}`,
  `diff --name-status -M -z ${RANGE} --`,
  `diff --no-renames --name-only -z ${RANGE} --`,
  `merge-base --is-ancestor ${ID} ${ID}`,
  `-c log.showSignature=false -c log.follow=false log --format=%B ${RANGE}`,
].map((shape) => new RegExp(`^${shape}$`))

/**
 * A git that answers a repeated read of committed objects with its first answer. The check of one run asks for the
 * same tree listing and the same diff in several steps, and each is a process: tens of milliseconds on Windows.
 */
export function rememberObjectReads(exec: GitExec): GitExec {
  const answers = new Map<string, ReturnType<GitExec["run"]>>()
  return {
    run(argv, options) {
      const command = argv.join(" ")
      const remembered =
        options.stdin === undefined &&
        options.indexFile === undefined &&
        argv.every((argument) => !argument.includes(" ")) &&
        OBJECT_READS.some((shape) => shape.test(command))
      if (!remembered) return exec.run(argv, options)
      const key = `${options.cwd}\0${command}`
      let answer = answers.get(key)
      if (answer === undefined) {
        answer = exec.run(argv, options)
        answers.set(key, answer)
        // A read that could not run (a timeout) is asked again.
        answer.catch(() => answers.delete(key))
      }
      return answer
    },
  }
}
