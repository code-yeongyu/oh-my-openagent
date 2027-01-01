// /memory — committed memory tree and file viewer.
//
// Default view is the committed HEAD content; working-tree changes render in a
// visually separate section. Output is read-only and never
// enters model context.

import {
  adoptExternalEdits,
  isAgreementLog,
  createLockRecord,
  memoryWriterLockPath,
  parseMemoryFile,
  withLock,
  type GitMemoryRepo,
} from "@oh-my-opencode/memory-core"

import { canLearnRules } from "@oh-my-opencode/model-core"
import { learningNotice } from "../wish-notice"
import { parseCommandArgs } from "./args"
import { runMemoryUnlock } from "./memory-unlock"
import { hasGitRepo, openRepo, shortSha } from "./repo"
import {
  displayLine,
  requireIdentity,
  respond,
  sessionIdOf,
  type MemoryCommandContext,
  type MemoryCommandDeps,
  type MemoryCommandIdentity,
} from "./types"
import { visibleStatus } from "./memfs-shared"
import { LAZY_MEMORY_COMMANDS, type MemoryCommandPort } from "./metadata"

function isSystemMarkdown(path: string): boolean {
  return path.startsWith("system/") && path.endsWith(".md")
}

function isSkillPath(path: string): boolean {
  return path.startsWith("skills/")
}

async function renderSystemSection(repo: GitMemoryRepo, head: string, paths: readonly string[]): Promise<string[]> {
  const systemPaths = paths.filter(isSystemMarkdown).sort((left, right) => left.localeCompare(right))
  if (systemPaths.length === 0) return ["## System memory (committed)", "", "_no system memory files committed_"]

  const lines = ["## System memory (committed)"]
  for (const path of systemPaths) {
    const raw = await repo.show(head, path)
    let heading = `### ${path}`
    let body = raw
    try {
      const parsed = parseMemoryFile(raw)
      heading = `### ${path} - ${parsed.frontmatter.description}`
      body = parsed.body
    } catch {
      heading = `### ${path} - (invalid frontmatter)`
    }
    lines.push("", displayLine(heading), "", body.trimEnd())
  }
  return lines
}

function renderNameSection(title: string, paths: readonly string[]): string[] {
  if (paths.length === 0) return []
  const sorted = [...paths].sort((left, right) => left.localeCompare(right))
  return ["", `## ${title}`, ...sorted.map((path) => `- ${displayLine(path)}`)]
}

export function registerMemoryCommand(pi: MemoryCommandPort, deps: MemoryCommandDeps): void {
  pi.registerCommand("memory", {
    ...LAZY_MEMORY_COMMANDS.memory,
    handler: async (args: string, ctx: MemoryCommandContext): Promise<string> => {
      const doctor = args.trimStart().match(/^doctor(?:\s+|$)(.*)$/s)
      if (doctor?.[1] !== undefined) {
        const { runDoctor } = await import("#omo-memory-doctor-runtime")
        return runDoctor(deps, ctx, doctor[1])
      }
      const identity = requireIdentity(deps, ctx)
      if (typeof identity === "string") return respond(ctx, identity, "error")

      const parsed = parseCommandArgs(args, { booleans: ["force"] })
      if (parsed.positionals.length === 1 && parsed.positionals[0] === "status") {
        const model = deps.factsSink?.learner?.()
        if (!model) return respond(ctx, "Rule learning is off or unavailable. You can add a rule with /agreements add.")
        const detail = canLearnRules(model)
          ? "This model can learn new rules. A fallback model must also qualify."
          : learningNotice(false) + "\n" + learningNotice(true)
        return respond(ctx, displayLine(model) + "\n" + detail)
      }
      if (parsed.positionals[0] === "unlock") {
        return runMemoryUnlock(ctx, identity, parsed.positionals.slice(1).join(" "), parsed.flags.get("force") === true)
      }
      if (parsed.positionals[0] === "adopt" && parsed.positionals.length === 1) {
        return runMemoryAdopt(deps, ctx, identity)
      }
      if (parsed.positionals.length > 0) {
        return respond(
          ctx,
          `unknown /memory subcommand "${parsed.positionals[0]}"; use /memory, /memory status, /memory adopt, /memory doctor, or /memory unlock <lock path>`,
          "error",
        )
      }

      if (!hasGitRepo(identity)) {
        return respond(
          ctx,
          `no memory repository for ${identity.identity} at ${identity.identityPaths.repo}; run /memfs init or /init to create one`,
          "error",
        )
      }

      const repo = openRepo(deps, identity)
      const head = await repo.head()
      if (head === null) {
        return respond(
          ctx,
          `memory repository at ${identity.identityPaths.repo} has no commits yet; run /init`,
          "error",
        )
      }

      const porcelain = (await repo.status()).split(/\r?\n/).filter((line) => line.trim().length > 0)
      const paths = await repo.lsTree(head)
      const externalPaths = paths.filter(
        (path) => !isAgreementLog(path) && !isSystemMarkdown(path) && !isSkillPath(path),
      )

      const lines = [
        `# Memory: ${identity.identity}`,
        `HEAD: ${shortSha(head)} (${porcelain.length === 0 ? "clean" : `dirty - ${porcelain.length} entr${porcelain.length === 1 ? "y" : "ies"}`})`,
        `Repository: ${identity.identityPaths.repo}`,
        "",
        ...(await renderSystemSection(repo, head, paths)),
        ...renderNameSection("External memory (committed)", externalPaths),
        ...renderNameSection("Skills (committed)", paths.filter(isSkillPath)),
      ]

      if (porcelain.length > 0) {
        lines.push("", "## Uncommitted changes", ...porcelain.filter(visibleStatus))
      }

      return respond(ctx, lines.join("\n"))
    },
  })
}

async function runMemoryAdopt(
  deps: MemoryCommandDeps,
  ctx: MemoryCommandContext,
  identity: MemoryCommandIdentity,
): Promise<string> {
  if (!hasGitRepo(identity)) {
    return respond(ctx, `no memory repository for ${identity.identity} at ${identity.identityPaths.repo}`, "error")
  }
  const sessionId = sessionIdOf(ctx)
  try {
    const result = await adoptExternalEdits({
      repo: openRepo(deps, identity),
      author: { agentId: identity.identity, authorName: "Human" },
      ...(sessionId === undefined ? {} : { sessionId }),
      lock: async (domain, operation) => {
        if (domain !== "memory-write") throw new Error(`unsupported lock domain '${domain}'`)
        const record = await createLockRecord(`/memory adopt (${identity.identity})`)
        return withLock(memoryWriterLockPath(identity.identityPaths.locks), record, operation, { waitTimeoutMs: 5_000 })
      },
    })
    if (result.status === "clean") return respond(ctx, "memory repository is clean; nothing to adopt")
    return respond(
      ctx,
      [
        `adopted the external edit as ${shortSha(result.sha)}:`,
        ...result.paths.map((path) => `- ${displayLine(path)}`),
      ].join("\n"),
    )
  } catch (error) {
    return respond(ctx, error instanceof Error ? error.message : String(error), "error")
  }
}
