import { plainText } from "../display-text"
import type { GitMemoryRepo } from "../git"
import type { Decision } from "./decide"
import { changeLedger, readLedger } from "./ledger"
import { answerInstruction, pickAgreementQuestions } from "./questions"

type Batch = NonNullable<ReturnType<typeof pickAgreementQuestions>>
type Receipt = { line: Batch["line"]; threshold: number }

// Session binding and the lazy commands sidecar are separate bundles in one process.
const key = Symbol.for("omo.memory.pendingQuestionReceipts")
const shared = globalThis as typeof globalThis & { [key]?: Map<string, Receipt> }
const pending = (shared[key] ??= new Map<string, Receipt>())

export function questionReceiptPending(dir: string) {
  return pending.has(dir)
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
  const retry = pending.get(repo.dir)
  if (retry) await save(repo, locksDir, retry.threshold)
  if (!display) return
  const { threshold, sender, now } = display
  const current = await readLedger(repo, "HEAD", { threshold })
  if (pickAgreementQuestions(current.ops, threshold, now(), sender)) await save(repo, locksDir, threshold, display)
}

async function save(repo: GitMemoryRepo, locksDir: string | undefined, threshold: number, display?: Display) {
  let receipt: Receipt | undefined
  await changeLedger(
    repo,
    { agentId: repo.agentId, authorName: repo.agentId },
    (ops): Decision => {
      receipt = pending.get(repo.dir)
      if (!receipt && display) {
        const batch = pickAgreementQuestions(ops, threshold, display.now(), display.sender)
        if (batch && display.show(notice(batch, display.korean))) {
          receipt = { line: batch.line, threshold }
          pending.set(repo.dir, receipt)
        }
      }
      return { outcome: "ignored", ops: receipt ? [receipt.line] : [] }
    },
    { threshold, locksDir, writer: "agreement-questions" },
  )
  if (receipt && pending.get(repo.dir) === receipt) pending.delete(repo.dir)
}
