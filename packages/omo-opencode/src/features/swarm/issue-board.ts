import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { SwarmIssue } from "./types"

/**
 * Issue Board: tasks are claimed atomically. The claim is a single
 * O_EXCL create, so racing peers resolve immediately and the loser
 * receives a refusal naming the current owner (never a silent wait).
 */
export type ClaimResult =
  | { readonly claimed: true; readonly issue: SwarmIssue }
  | { readonly claimed: false; readonly owner: string | null; readonly issue: SwarmIssue }

const ALLOWED_TRANSITIONS: Record<SwarmIssue["status"], readonly SwarmIssue["status"][]> = {
  open: ["claimed", "dropped"],
  claimed: ["done", "dropped", "open"],
  done: [],
  dropped: ["open"],
}

export class IssueBoard {
  readonly root: string

  constructor(root: string) {
    this.root = root
    mkdirSync(join(root, "issues"), { recursive: true })
    mkdirSync(join(root, "claims"), { recursive: true })
  }

  private issuePath(id: string): string {
    return join(this.root, "issues", `${id}.json`)
  }

  private claimPath(id: string): string {
    return join(this.root, "claims", `${id}.claim`)
  }

  private save(issue: SwarmIssue): SwarmIssue {
    const file = this.issuePath(issue.id)
    const tmp = `${file}.tmp-${process.pid}`
    writeFileSync(tmp, JSON.stringify(issue, null, 2), "utf8")
    renameSync(tmp, file)
    return issue
  }

  get(id: string): SwarmIssue | null {
    const file = this.issuePath(id)
    if (!existsSync(file)) return null
    return JSON.parse(readFileSync(file, "utf8")) as SwarmIssue
  }

  create(id: string, title: string): SwarmIssue {
    const existing = this.get(id)
    if (existing) return existing
    return this.save({ id, title, status: "open", owner: null, threadId: null, updatedAt: new Date().toISOString() })
  }

  claim(id: string, owner: string, threadId: string | null = null): ClaimResult {
    const issue = this.get(id)
    if (!issue) throw new Error(`issue not found: ${id}`)
    if (issue.status === "done" || issue.status === "dropped") {
      return { claimed: false, owner: issue.owner, issue }
    }
    try {
      writeFileSync(this.claimPath(id), JSON.stringify({ owner, threadId }), { encoding: "utf8", flag: "wx" })
    } catch {
      const current = this.get(id) ?? issue
      return { claimed: false, owner: current.owner, issue: current }
    }
    const claimed = this.save({ ...issue, status: "claimed", owner, threadId, updatedAt: new Date().toISOString() })
    return { claimed: true, issue: claimed }
  }

  release(id: string, owner?: string): SwarmIssue {
    const issue = this.get(id)
    if (!issue) throw new Error(`issue not found: ${id}`)
    if (owner !== undefined && issue.owner !== null && issue.owner !== owner) {
      throw new Error(`release refused: issue ${id} is owned by ${issue.owner}, not ${owner}`)
    }
    rmSync(this.claimPath(id), { force: true })
    return this.save({ ...issue, status: "open", owner: null, threadId: null, updatedAt: new Date().toISOString() })
  }

  updateStatus(id: string, status: SwarmIssue["status"], owner?: string): SwarmIssue {
    const issue = this.get(id)
    if (!issue) throw new Error(`issue not found: ${id}`)
    if (!ALLOWED_TRANSITIONS[issue.status].includes(status)) {
      throw new Error(`invalid issue transition ${issue.status} -> ${status} for ${id}`)
    }
    return this.save({
      ...issue,
      status,
      owner: status === "open" ? null : (owner ?? issue.owner),
      updatedAt: new Date().toISOString(),
    })
  }
}
