import {
  changeLedger,
  GitMemoryRepo,
  pickAgreementQuestions,
  plainText,
  readLedger,
  type AgreementDecision,
} from "@oh-my-opencode/memory-core"
import type { MemoryIdentityContext } from "./context"
import { createMemoryWriterLock } from "./engine-session"
import { wishLanguage } from "./wish-notice"

type Batch = NonNullable<ReturnType<typeof pickAgreementQuestions>>

function notice({ questions }: Batch, korean: boolean) {
  return questions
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
    .join("\n\n")
}

export async function reserveQuestions(
  { identity, identityPaths }: MemoryIdentityContext,
  threshold: number,
  turn: { text: string; sender?: { id: string } },
  show: (notice: string) => boolean,
  now: () => number,
) {
  const repo = new GitMemoryRepo({ dir: identityPaths.repo, agentId: identity })
  const current = await readLedger(repo, "HEAD", { threshold })
  if (!pickAgreementQuestions(current.ops, threshold, now(), turn.sender)) return
  const lock = createMemoryWriterLock(identity, identityPaths, { lockWaitTimeoutMs: 0 })
  let shown: Batch | undefined
  await changeLedger(
    repo,
    { agentId: identity, authorName: identity },
    (ops): AgreementDecision => {
      // Publication can retry after a concurrent checkout. Only show once.
      if (!shown) {
        const batch = pickAgreementQuestions(ops, threshold, now(), turn.sender)
        if (!batch || !show(notice(batch, wishLanguage(turn.text) === "ko"))) return { outcome: "ignored", ops: [] }
        shown = batch
      }
      return { outcome: "ignored", ops: [shown.line] }
    },
    { threshold, lock, writer: "agreement-questions" },
  )
}
