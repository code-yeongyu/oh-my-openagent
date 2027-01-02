import { deliverAgreementQuestions, GitMemoryRepo } from "@oh-my-opencode/memory-core"
import type { MemoryIdentityContext } from "./context"
import { wishLanguage } from "./wish-notice"

function open({ identity, identityPaths }: MemoryIdentityContext) {
  return new GitMemoryRepo({ dir: identityPaths.repo, agentId: identity })
}

export async function reserveQuestions(
  context: MemoryIdentityContext,
  threshold: number,
  turn: { text: string; sender?: { id: string } },
  show: (notice: string) => boolean,
  now: () => number,
) {
  await deliverAgreementQuestions(open(context), context.identityPaths.locks, {
    threshold,
    sender: turn.sender,
    korean: wishLanguage(turn.text) === "ko",
    show,
    now,
  })
}

export async function retryQuestionReceipt(context: MemoryIdentityContext) {
  await deliverAgreementQuestions(open(context), context.identityPaths.locks)
}
