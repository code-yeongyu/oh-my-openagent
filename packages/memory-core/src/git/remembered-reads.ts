import type { GitExec, GitExecOptions, GitExecResult } from "./exec"

class ObjectReader implements GitExec {
  constructor(readonly run: GitExec["run"]) {}
}

/** The records of `git cat-file --batch` output, one for each requested id, as git printed them. */
function batchRecords(output: Buffer, count: number): Buffer[] | undefined {
  const records: Buffer[] = []
  let offset = 0
  while (offset < output.length) {
    const newline = output.indexOf(0x0a, offset)
    if (newline === -1) return undefined
    const [, , size] = output.toString("utf8", offset, newline).split(" ")
    const end = size === undefined ? newline + 1 : newline + 1 + Number.parseInt(size, 10) + 1
    if (!Number.isSafeInteger(end) || end > output.length) return undefined
    records.push(output.subarray(offset, end))
    offset = end
  }
  return records.length === count ? records : undefined
}

/**
 * A git that answers a repeated read of committed objects with its first answer. The check of one run asks for the
 * same tree listing, the same diff and the same blobs in several steps, and each is a process: tens of milliseconds
 * on Windows. Blobs asked for by id in a batch are read once each, whichever step asks first.
 */
export function rememberObjectReads(exec: GitExec): GitExec {
  if (exec instanceof ObjectReader) return exec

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
    `diff --raw --no-abbrev --no-renames -z ${RANGE} --`,
    `merge-base --is-ancestor ${ID} ${ID}`,
    `rev-list --reverse ${RANGE}`,
    `rev-parse --verify ${ID}\\^\\{tree\\}`,
    `-c log.showSignature=false -c log.follow=false log --format=%B ${RANGE}`,
  ].map((shape) => new RegExp(`^${shape}$`))
  const IDS_ONLY = new RegExp(`^(?:${ID}\\n)+$`)

  const answers = new Map<string, Promise<GitExecResult>>()
  const objects = new Map<string, Buffer>()

  async function batch(ids: readonly string[], options: GitExecOptions): Promise<GitExecResult> {
    const key = (id: string): string => `${options.cwd}\0${id}`
    const unread = [...new Set(ids)].filter((id) => !objects.has(key(id)))
    const fresh = new Map<string, Buffer>()
    if (unread.length > 0) {
      const result = await exec.run(["cat-file", "--batch"], { ...options, stdin: `${unread.join("\n")}\n` })
      const records =
        result.code === 0 && result.stdoutBytes ? batchRecords(result.stdoutBytes, unread.length) : undefined
      // Output that cannot be told apart record by record: the request is answered by git as it was asked.
      if (records === undefined)
        return unread.length === ids.length ? result : exec.run(["cat-file", "--batch"], options)
      unread.forEach((id, index) => fresh.set(id, records[index] ?? Buffer.alloc(0)))
      // An object git does not have is asked for again: it may be written later.
      for (const [id, record] of fresh)
        if (!record.subarray(0, record.indexOf(0x0a)).toString().endsWith(" missing")) objects.set(key(id), record)
    }
    const stdoutBytes = Buffer.concat(ids.map((id) => objects.get(key(id)) ?? fresh.get(id) ?? Buffer.alloc(0)))
    return { code: 0, stdout: stdoutBytes.toString("utf8"), stderr: "", stdoutBytes }
  }

  return new ObjectReader((argv, options) => {
    if (options.indexFile !== undefined || argv.some((argument) => argument.includes(" ")))
      return exec.run(argv, options)
    const command = argv.join(" ")
    if (command === "cat-file --batch" && typeof options.stdin === "string" && IDS_ONLY.test(options.stdin)) {
      return batch(options.stdin.split("\n").filter(Boolean), options)
    }
    if (options.stdin !== undefined || !OBJECT_READS.some((shape) => shape.test(command)))
      return exec.run(argv, options)
    const key = `${options.cwd}\0${command}`
    let answer = answers.get(key)
    if (answer === undefined) {
      answer = exec.run(argv, options)
      answers.set(key, answer)
      answer.then(
        ({ code }) => {
          if (code !== 0) answers.delete(key)
        },
        () => answers.delete(key),
      )
    }
    return answer
  })
}
