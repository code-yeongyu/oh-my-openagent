import { posix } from "node:path"

/** The unified box dialect core: a sandbox box, a remote machine and an ssh host all have this shape. */
export interface ProjectionTarget {
  readonly name: string
  exec(
    command: string | readonly string[],
    options?: { readonly timeoutSeconds?: number },
  ): Promise<{ readonly exitCode: number | undefined; readonly stdout: string; readonly stderr: string }>
  spawn(command: string | readonly string[], options?: object): Promise<object>
  readonly files: {
    read(path: string): Promise<string>
    write(path: string, content: string): Promise<unknown>
    list(path: string): Promise<readonly { readonly name: string; readonly kind: string }[]>
    delete(path: string, options?: { readonly recursive?: boolean }): Promise<void>
  }
}

export type ProjectionRefusalCode =
  | "invalid_scope"
  | "personal_on_foreign"
  | "hub_empty"
  | "other_projection"
  | "target_failed"
  | "not_projected"
  | "uncollected_writes"
  | "hub_refused"

export interface ProjectionRefused {
  readonly kind: "refused"
  readonly code: ProjectionRefusalCode
  readonly message: string
  readonly next_action: string
  readonly details?: Readonly<Record<string, unknown>>
}

export class ProjectionRefusal extends Error {
  constructor(
    readonly code: ProjectionRefusalCode,
    message: string,
    readonly nextAction: string,
    readonly details?: Readonly<Record<string, unknown>>,
  ) {
    super(message)
  }

  toResult(): ProjectionRefused {
    return {
      kind: "refused",
      code: this.code,
      message: this.message,
      next_action: this.nextAction,
      ...(this.details === undefined ? {} : { details: this.details }),
    }
  }
}

export async function settle<T>(run: () => Promise<T>): Promise<T | ProjectionRefused> {
  try {
    return await run()
  } catch (error) {
    if (error instanceof ProjectionRefusal) return error.toResult()
    throw error
  }
}

function isNotFound(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false
  return Reflect.get(error, "kind") === "not_found" || Reflect.get(error, "code") === "ENOENT"
}

function failed(target: ProjectionTarget, call: string, error: unknown): ProjectionRefusal {
  const kind = typeof error === "object" && error !== null ? Reflect.get(error, "kind") : undefined
  return new ProjectionRefusal(
    "target_failed",
    `the target ${target.name} failed a ${call} call`,
    "check that the target is reachable, then call again",
    { call, ...(typeof kind === "string" ? { kind } : {}) },
  )
}

export async function onTarget<T>(target: ProjectionTarget, call: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    throw failed(target, call, error)
  }
}

export async function readIfPresent(target: ProjectionTarget, path: string): Promise<string | undefined> {
  try {
    return await target.files.read(path)
  } catch (error) {
    if (isNotFound(error)) return undefined
    throw failed(target, "files.read", error)
  }
}

export async function listEntries(
  target: ProjectionTarget,
  dir: string,
): Promise<readonly { readonly name: string; readonly kind: string }[] | undefined> {
  try {
    return await target.files.list(dir)
  } catch (error) {
    if (isNotFound(error)) return undefined
    throw failed(target, "files.list", error)
  }
}

export async function listFiles(target: ProjectionTarget, dir: string): Promise<string[] | undefined> {
  const entries = await listEntries(target, dir)
  if (entries === undefined) return undefined
  const files: string[] = []
  for (const entry of entries) {
    if (entry.kind === "dir") {
      const nested = (await listFiles(target, posix.join(dir, entry.name))) ?? []
      files.push(...nested.map((path) => `${entry.name}/${path}`))
    } else files.push(entry.name)
  }
  return files.sort()
}

export async function run(target: ProjectionTarget, argv: readonly string[]): Promise<string> {
  const result = await onTarget(target, "exec", () => target.exec(argv, { timeoutSeconds: 60 }))
  if (result.exitCode !== 0)
    throw new ProjectionRefusal(
      "target_failed",
      `the target ${target.name} could not run ${argv[0] ?? "a command"}`,
      "check the target's shell and permissions, then call again",
      { call: argv[0], exitCode: result.exitCode },
    )
  return result.stdout
}
