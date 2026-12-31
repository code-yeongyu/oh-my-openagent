// /agreements: the person's own surface over system/agreements.md. It is the only writer that may
// create, reword, acknowledge, or drop an item written by the person (`by: human`); automation is
// refused those edits by memory-core's agreements guard.

import { join } from "node:path"

import { mkdir, writeFile } from "@oh-my-opencode/memory-core/fs"
import {
  AGREEMENTS_PATH,
  ackAgreement,
  addHumanAgreement,
  agreementItemsOf,
  agreementTextProblem,
  cleanAgreementText,
  commitMemoryWrite,
  createLockRecord,
  dropAgreement,
  restoreAgreement,
  retireAgreement,
  memoryWriterLockPath,
  readAgreementsWorktree,
  renderAgreementsFile,
  strippedLegacyUserHeader,
  sortAgreements,
  withLock,
  type AgreementItem,
  type GitMemoryRepo,
  type MemoryWriteLock,
} from "@oh-my-opencode/memory-core"

import { explain } from "./agreements-explain"
import { hasGitRepo, openRepo } from "./repo"
import {
  displayLine,
  requireIdentity,
  respond,
  sessionIdOf,
  type MemoryCommandContext,
  type MemoryCommandDeps,
  type MemoryCommandIdentity,
} from "./types"
import { LAZY_MEMORY_COMMANDS, type MemoryCommandPort } from "./metadata"

const USAGE = "usage: /agreements " + LAZY_MEMORY_COMMANDS.agreements.argumentHint

export function registerAgreementsCommand(pi: MemoryCommandPort, deps: MemoryCommandDeps): void {
  pi.registerCommand("agreements", {
    ...LAZY_MEMORY_COMMANDS.agreements,
    handler: async (args: string, ctx: MemoryCommandContext): Promise<string> => {
      const identity = requireIdentity(deps, ctx)
      if (typeof identity === "string") return respond(ctx, identity, "error")
      if (!hasGitRepo(identity))
        return respond(ctx, "memory repository is not initialized yet; run /memfs init first", "error")
      const [verb = "list", ...rest] = args.trim().split(/\s+/).filter(Boolean)
      const repo = openRepo(deps, identity)
      if (verb === "explain") return explain(repo, ctx, rest)
      if (verb === "list") {
        if (rest.length && (rest.length !== 1 || rest[0] !== "--all")) return respond(ctx, USAGE, "error")
        return respond(ctx, renderList(agreementItemsOf(await readAgreementsWorktree(repo.dir)), rest[0] === "--all"))
      }
      if (verb === "add") return add(deps, ctx, identity, repo, rest)
      if (
        (verb === "ack" || verb === "drop" || verb === "retire" || verb === "restore") &&
        rest.length === 1 &&
        rest[0] !== undefined
      ) {
        const id = rest[0]
        const change = { ack: ackAgreement, drop: dropAgreement, retire: retireAgreement, restore: restoreAgreement }[
          verb
        ]
        return write(
          deps,
          ctx,
          identity,
          repo,
          `${verb} agreement ${id}`,
          (items, now) => change(items, id, now),
          verb === "restore" ? `no retired agreement has id ${id}` : `no agreement has id ${id}`,
        )
      }
      return respond(ctx, USAGE, "error")
    },
  })
}

function add(
  deps: MemoryCommandDeps,
  ctx: MemoryCommandContext,
  identity: MemoryCommandIdentity,
  repo: GitMemoryRepo,
  words: readonly string[],
): Promise<string> | string {
  const project = words[0] === "--project"
  const text = cleanAgreementText((project ? words.slice(1) : words).join(" "))
  const problem = agreementTextProblem(text)
  if (problem !== undefined) return respond(ctx, `${problem}\n${USAGE}`, "error")
  return write(deps, ctx, identity, repo, "add agreement", (items, now) =>
    addHumanAgreement(items, text, project ? "project" : "global", new Date(now).toISOString().slice(0, 10), now),
  )
}

async function write(
  deps: MemoryCommandDeps,
  ctx: MemoryCommandContext,
  identity: MemoryCommandIdentity,
  repo: GitMemoryRepo,
  reason: string,
  change: (items: readonly AgreementItem[], now: number) => readonly AgreementItem[] | undefined,
  missing = "nothing to change",
): Promise<string> {
  let unknown = false
  const sessionId = sessionIdOf(ctx)
  try {
    const result = await commitMemoryWrite({
      repo,
      lock: writerLock(identity),
      reason,
      author: { agentId: identity.identity, authorName: "Human" },
      writer: "human-command",
      ...(sessionId === undefined ? {} : { provenance: { sessionId, userTurns: 0 } }),
      successLabel: `/agreements ${reason}`,
      apply: async () => {
        const existing = await readAgreementsWorktree(repo.dir)
        const current = agreementItemsOf(existing)
        const next = change(current, deps.now?.() ?? Date.now())
        if (next === undefined) {
          unknown = true
          return { affectedPaths: [] }
        }
        const { settings } = deps.loadSettings()
        const limit = settings.agents[identity.identity]?.agreements?.max_items ?? settings.agreements.max_items
        const activeCount = (items: readonly AgreementItem[]) =>
          items.filter((item) => item.status !== "retired").length
        const count = activeCount(next)
        if (count > limit && count > activeCount(current)) {
          throw new Error(
            `The agreement list is full (limit ${limit}). Use /agreements retire <id> to make room, then retry. No rules changed.`,
          )
        }
        await mkdir(join(repo.dir, "system"), { recursive: true })
        const rendered = renderAgreementsFile(existing, next)
        await writeFile(join(repo.dir, AGREEMENTS_PATH), rendered, "utf8")
        return strippedLegacyUserHeader(existing, rendered)
          ? { affectedPaths: [AGREEMENTS_PATH], strippedPaths: [AGREEMENTS_PATH] }
          : { affectedPaths: [AGREEMENTS_PATH] }
      },
    })
    deps.bustPromptCache()
    return respond(ctx, `${result.message}\n${renderList(agreementItemsOf(await readAgreementsWorktree(repo.dir)))}`)
  } catch (error) {
    if (unknown) return respond(ctx, missing, "error")
    return respond(ctx, error instanceof Error ? error.message : String(error), "error")
  }
}

function writerLock(identity: MemoryCommandIdentity): MemoryWriteLock {
  return async (domain, operation) => {
    if (domain !== "memory-write") throw new Error(`unsupported lock domain '${domain}'`)
    const record = await createLockRecord(`/agreements (${identity.identity})`)
    return withLock(memoryWriterLockPath(identity.identityPaths.locks), record, operation, { waitTimeoutMs: 5_000 })
  }
}

function renderList(items: readonly AgreementItem[], all = false): string {
  if (items.length === 0) return "no agreements yet; /agreements add <text> records one in your words"
  const ordered = sortAgreements(all ? items : items.filter((item) => item.status !== "retired"))
  if (!ordered.length) return "All agreements are retired. See /agreements list --all."
  const flagged = ordered.filter((item) => item.status === "needs-human")
  return [...flagged, ...ordered.filter((item) => item.status !== "needs-human")]
    .map((item) =>
      [
        `${item.id}  [${item.scope}] [${item.by}] recorded x${item.n}${item.status === "active" ? "" : "  " + item.status.toUpperCase()}`,
        `  ${displayLine(item.text)}`,
        `  since ${item.since ?? "?"}, last ${item.last ?? "never"}`,
        ...(item.proposal
          ? [`  Proposed retirement: ${displayLine(item.proposal)} (/agreements retire ${item.id})`]
          : []),
      ].join("\n"),
    )
    .join("\n")
}
