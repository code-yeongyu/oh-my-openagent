import { basename, dirname, join } from "node:path"
import { readdirSync, rmdir } from "../fs/resilient"
import { RUNTIME_DIRNAME, REPO_DIRNAME } from "../identity/layout"
import { markNoticeShown } from "./notice-watermark"
import { line, parseLog, type Op } from "./ops"
import { plainText } from "../display-text"
import type { GitMemoryRepo } from "../git"
import type { Decision } from "./decide"
import { changeLedger, readLedger, withLedgerLock } from "./ledger"
import { answerInstruction, pickAgreementQuestions } from "./questions"

type Batch = NonNullable<ReturnType<typeof pickAgreementQuestions>>
type Receipt = { line: Extract<Op, { op: "asked" }>; threshold: number }

// Session binding and the lazy commands sidecar are separate bundles in one process.
const key = Symbol.for("omo.memory.pendingQuestionReceipts")
const shared = globalThis as typeof globalThis & { [key]?: Map<string, Receipt> }
const pending = (shared[key] ??= new Map<string, Receipt>())

function folder(dir: string) {
  const runtime = join(dirname(dir), RUNTIME_DIRNAME, "notices", "questions")
  return basename(dir) === REPO_DIRNAME ? runtime : join(runtime, basename(dir))
}

// One directory create records the entire receipt, with no partial file to replay.
function marker(dir: string, receipt: Receipt) {
  return join(folder(dir), receipt.threshold + "." + Buffer.from(line(receipt.line)).toString("base64url"))
}

function receipts(dir: string) {
  let names: string[]
  try {
    names = readdirSync(folder(dir))
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return []
    throw error
  }
  const result: Receipt[] = []
  for (const name of names) {
    const [value, encoded] = name.split(".")
    const threshold = Number(value)
    if (!encoded || !Number.isSafeInteger(threshold)) continue
    const [row] = parseLog(Buffer.from(encoded, "base64url").toString()).ops
    if (row?.op === "asked" && row.at !== undefined) result.push({ line: row, threshold })
  }
  return result
}

export function questionReceiptPending(dir: string) {
  try {
    return pending.has(dir) || receipts(dir).length > 0
  } catch {
    // Let background recovery report the read failure without breaking session binding.
    return true
  }
}

function notice({ questions }: Batch, korean: boolean) {
  return (
    questions
      .map(({ id, day, quote, why, target }) => {
        const conflict = why === "conflict"
        const limit = why === "missing_limit"
        const reason = korean
          ? conflict
            ? "다른 지시와 충돌해요. 기존 규칙을 유지하는 걸 권해요."
            : limit
              ? "어떤 제한이 필요한지 불분명해요. 규칙으로 저장하지 않는 걸 권해요."
              : "무엇에 적용할지 불분명해요. 규칙으로 저장하지 않는 걸 권해요."
          : conflict
            ? "This conflicts with another instruction. I recommend keeping the existing rule."
            : limit
              ? "A limit is missing. I recommend dropping this question."
              : "What does this apply to? I recommend dropping this question."
        const change = conflict
          ? korean
            ? " 바꾸려면 /agreements 에서 기존 규칙을 확인한 뒤 직접 종료하고 새 규칙을 추가하세요."
            : " To change a rule, review it in /agreements, retire it and add the new rule by hand."
          : ""
        return [
          day + " “" + plainText(quote).replace(/\s+/gu, " ") + "”",
          reason + change + (target ? " (" + target + ")" : ""),
          "/agreements drop question " + id,
          "/agreements answer " + id + (korean ? " <새 프로젝트 규칙 전체>" : " <complete new project rule>"),
        ].join("\n")
      })
      .join("\n\n") +
    "\n" +
    answerInstruction(korean)
  )
}

type Display = {
  threshold: number
  sender?: { id: string }
  korean: boolean
  show: (notice: string) => boolean
  now: () => number
}

export async function deliverAgreementQuestions(repo: GitMemoryRepo, locksDir?: string, display?: Display) {
  const retry = pending.get(repo.dir) ?? receipts(repo.dir)[0]
  if (retry) await save(repo, locksDir, retry.threshold, undefined, display ? 0 : 250)
  if (!display) return
  const { threshold, sender, now } = display
  const current = await readLedger(repo, "HEAD", { threshold })
  if (pickAgreementQuestions(current.ops, threshold, now(), sender)) await save(repo, locksDir, threshold, display)
}

async function save(
  repo: GitMemoryRepo,
  locksDir: string | undefined,
  threshold: number,
  display?: Display,
  waitTimeoutMs = 0,
) {
  let receipt: Receipt | undefined
  const saved: Receipt[] = []
  await changeLedger(
    repo,
    { agentId: repo.agentId, authorName: repo.agentId },
    async (ops): Promise<Decision> => {
      const local = receipts(repo.dir)
      const days = new Set(ops.flatMap((o) => (o.op === "asked" ? [o.day] : [])))
      const logged = new Set(ops.filter((o) => o.op === "asked").map(line))
      const additions: Op[] = []
      receipt = pending.get(repo.dir)
      for (const prior of local) {
        // Another device's line for this day can cover different questions. Keep our own count locally.
        if (!days.has(prior.line.day) || logged.has(line(prior.line))) saved.push(prior)
        if (!days.has(prior.line.day)) {
          additions.push(prior.line)
          days.add(prior.line.day)
        }
      }
      if (receipt && !days.has(receipt.line.day)) additions.push(receipt.line)
      if (!receipt && display && !additions.length) {
        const history = [...ops, ...local.map((r) => r.line)]
        const batch = pickAgreementQuestions(history, threshold, display.now(), display.sender)
        if (batch && display.show(notice(batch, display.korean))) {
          receipt = { line: batch.line, threshold }
          pending.set(repo.dir, receipt)
          additions.push(batch.line)
          try {
            await markNoticeShown(marker(repo.dir, receipt))
            saved.push(receipt)
          } catch (error) {
            // Keep the in-process copy and still try Git if the runtime directory is unwritable.
            console.warn("Could not mark agreement questions as shown", error)
          }
        }
      }
      return { outcome: "ignored", ops: additions }
    },
    {
      threshold,
      writer: "agreement-questions",
      // At bind, the status sample can briefly own the writer. A turn never waits for it.
      lock: (_, write) => withLedgerLock(repo, locksDir, write, waitTimeoutMs),
    },
  )
  if (receipt && pending.get(repo.dir) === receipt) pending.delete(repo.dir)
  for (const item of saved) {
    try {
      await rmdir(marker(repo.dir, item))
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error
    }
  }
}
