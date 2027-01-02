import { NOT_SENT } from "@oh-my-opencode/omo-computer-sdk"

import type { UserQuestion } from "./confirm-question"
import type { CellLifetimes } from "./desktop-users"
import type { ComputerRules } from "./permission-rules"
import { type Refusal, RunQuestion, type Stop } from "./run-question"
import { STOP_EXPLAINED } from "./user-stop"

type Tier = keyof ComputerRules

/** What a yes to looking means for input, which has a rule of its own. */
const INPUT_BESIDE_LOOKING: Readonly<Record<ComputerRules["exec"], string>> = {
  allow: "Your rules also let it click, type and open apps without asking.",
  ask: "It asks again before it clicks, types or opens an app.",
  deny: "It cannot click or type.",
}

/** What the user reads. It says what the agent may do after a yes, and the rules decide that together with the answer. */
function questionFor(tier: Tier, rules: ComputerRules): UserQuestion {
  switch (tier) {
    case "read":
      return {
        title: "Let the agent look at your screen?",
        body: `It can read the windows and take pictures of the screen until this task ends. ${INPUT_BESIDE_LOOKING[rules.exec]}`,
      }
    case "exec": {
      const may =
        rules.read === "deny"
          ? "It can click, type and open apps until this task ends. It cannot look at your screen."
          : "It can look at your screen, click, type and open apps until this task ends."
      return {
        title: "Let the agent use apps on this computer?",
        body: `${may} The next task asks again. Your stop key ends it at any time.`,
      }
    }
    default:
      return tier satisfies never
  }
}

const REFUSED: Readonly<Record<Refusal | "denied_by_rule", string>> = {
  denied_by_rule: "The user's permission rules do not allow this. Nothing was sent. Do not try again.",
  declined: "The user did not allow this for the current task. Nothing was sent. Say what is left to do.",
  ...STOP_EXPLAINED,
}

/** The user's rules or answer keep a call from the engine. */
export class ComputerNotAllowed extends Error {
  readonly code = "COMPUTER_NOT_ALLOWED"
  readonly disposition = { ...NOT_SENT, retry: "after_user" }
  readonly reason: keyof typeof REFUSED

  constructor(reason: keyof typeof REFUSED) {
    super(REFUSED[reason])
    this.name = "ComputerNotAllowed"
    this.reason = reason
  }
}

/** The ends of a cell or a turn after which the task goes on. */
const TASK_GOES_ON: ReadonlySet<unknown> = new Set(["cell_end", "cell_error", "turn_end"])

/** The ends of the approvals that their owner does not cause. */
export interface ApprovalEnds {
  readonly ruleChanged: () => void
  /** A cell, a turn or the session ended before its work did; an open question is still open. */
  readonly cutShort: () => void
}

/**
 * What the user allows the agent now: their rules and, where a rule says `ask`, their answer. The answer covers the
 * current run and no more. It ends with the run, an interrupt, the user's stop and a changed rule.
 */
export class RunApprovals {
  readonly #rules: () => ComputerRules
  readonly #questions: Readonly<Record<Tier, RunQuestion>>
  readonly #watched = new WeakSet<AbortSignal>()
  /** The rules the answers were given under. */
  #under: string | undefined

  readonly #ends: ApprovalEnds

  constructor(
    rules: () => ComputerRules,
    ask: (question: UserQuestion, signal: AbortSignal) => Promise<boolean>,
    ends: ApprovalEnds,
  ) {
    this.#rules = rules
    this.#ends = ends
    this.#questions = {
      read: new RunQuestion((signal) => ask(questionFor("read", rules()), signal)),
      exec: new RunQuestion((signal) => ask(questionFor("exec", rules()), signal)),
    }
  }

  /** What the engine is told: an `ask` is an `allow` only while the user's answer counts. */
  permissions(): ComputerRules {
    const rules = this.#rules()
    const under = JSON.stringify(rules)
    const isChanged = this.#under !== undefined && under !== this.#under
    this.#under = under
    if (isChanged) {
      this.end()
      this.#ends.ruleChanged()
    }
    const { read, exec } = this.#questions
    // Who may click and type has to look, so the answer for input covers both.
    return {
      read: rules.read === "ask" && (read.isApproved || exec.isApproved) ? "allow" : rules.read,
      exec: rules.exec === "ask" && exec.isApproved ? "allow" : rules.exec,
    }
  }

  /** Resolves when the user allows a call of this tier, now or earlier in the run. */
  async admit(tier: Tier, signal: AbortSignal): Promise<void> {
    const decision = this.permissions()[tier]
    switch (decision) {
      case "allow":
        return
      case "deny":
        throw new ComputerNotAllowed("denied_by_rule")
      case "ask": {
        const { read, exec } = this.#questions
        const [own, other] = tier === "read" ? [read, exec] : [exec, read]
        // Never two questions at once. The answer to the open one, or what changed meanwhile, may settle this call too.
        if (!own.isOpen && other.isOpen) {
          await other.answer(signal)
          return this.admit(tier, signal)
        }
        const answer = await own.answer(signal)
        if (answer !== "approved") throw new ComputerNotAllowed(answer)
        return
      }
      default:
        return decision satisfies never
    }
  }

  /** Follows the cell of a call. To be asked first: what else ends with the cell may close the question. */
  watch({ cell, turn }: CellLifetimes): void {
    for (const lifetime of [cell, turn]) this.#watch(lifetime)
  }

  #watch(lifetime: AbortSignal): void {
    if (this.#watched.has(lifetime)) return
    this.#watched.add(lifetime)
    const ended = () => {
      if (TASK_GOES_ON.has(lifetime.reason)) return
      this.#ends.cutShort()
      this.end()
    }
    lifetime.addEventListener("abort", ended, { once: true })
  }

  end(): void {
    for (const question of Object.values(this.#questions)) question.end()
  }

  get isAsking(): boolean {
    return Object.values(this.#questions).some(({ isOpen }) => isOpen)
  }

  stop(why: Stop): void {
    for (const question of Object.values(this.#questions)) question.stop(why)
  }

  liftStop(): void {
    for (const question of Object.values(this.#questions)) question.liftStop()
  }

  reopen(): void {
    for (const question of Object.values(this.#questions)) question.reopen()
  }
}
