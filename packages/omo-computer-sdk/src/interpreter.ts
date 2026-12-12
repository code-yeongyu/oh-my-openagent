import { classifyCallChain } from "@oh-my-opencode/omo-computer-protocol"

import { ComputerRefusal, ComputerStepError } from "./errors.ts"
import type { ComputerSession, HelperResult } from "./session.ts"

/** One helper call as data: no code string, nothing evaluated. */
export interface HelperStep {
  readonly method: string
  readonly args?: readonly unknown[]
}

/** A pause between steps of a sequence (the CUA `wait` action). */
export interface WaitStep {
  readonly wait: number
}

export interface InterpreterOptions {
  readonly callId: string
  readonly sleep?: (ms: number) => Promise<void>
}

function paramsOf(step: HelperStep): Record<string, unknown> {
  const first = step.args?.[0]
  return typeof first === "object" && first !== null && !Array.isArray(first) ? { ...first } : {}
}

function returnedTarget(value: unknown): string | undefined {
  const first = Array.isArray(value) ? value[0] : value
  const id = typeof first === "object" && first !== null ? Reflect.get(first, "id") : undefined
  return typeof id === "string" ? id : undefined
}

/**
 * `tool.computer({action:"call", chain})`: one helper, optionally followed by one call on the window the first
 * returns. The whole chain is classified before its first hop runs.
 */
export async function runChain(
  session: ComputerSession,
  chain: readonly HelperStep[],
  options: InterpreterOptions,
): Promise<HelperResult> {
  const verdict = classifyCallChain(chain)
  if (verdict.kind === "refused")
    throw new ComputerRefusal(verdict.reason, `the chain is refused: ${verdict.reason}`, verdict.method)
  if (chain.length > 2)
    throw new ComputerRefusal("chain_too_long", "a chain is one helper and at most one call on what it returns")
  const [first, follow] = chain
  if (first === undefined) throw new ComputerRefusal("empty_chain", "the chain is empty")
  const head = await session.call(first.method, paramsOf(first), options)
  if (follow === undefined) return head
  const target = returnedTarget(head.value)
  if (target === undefined)
    throw new ComputerRefusal("no_target", `${first.method} returned no window for ${follow.method}`, follow.method)
  return session.call(follow.method, { target, ...paramsOf(follow) }, options)
}

export interface SequenceFailure {
  readonly index: number
  readonly method: string
  readonly code: string
  readonly message: string
  readonly data: Readonly<Record<string, unknown>> | null
}

export interface SequenceOutcome {
  readonly results: readonly HelperResult[]
  readonly failure: SequenceFailure | null
}

const realSleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))

/** A batch of independent steps run in order; the first failed step ends it and nothing after it is sent. */
export async function runSequence(
  session: ComputerSession,
  steps: readonly (HelperStep | WaitStep)[],
  options: InterpreterOptions,
): Promise<SequenceOutcome> {
  const results: HelperResult[] = []
  const sleep = options.sleep ?? realSleep
  for (const [index, step] of steps.entries()) {
    if ("wait" in step) {
      await sleep(step.wait)
      continue
    }
    try {
      results.push(await session.call(step.method, paramsOf(step), options))
    } catch (error) {
      if (error instanceof ComputerStepError)
        return {
          results,
          failure: { index, method: step.method, code: error.code, message: error.message, data: error.data },
        }
      if (error instanceof ComputerRefusal)
        return {
          results,
          failure: { index, method: step.method, code: error.reason, message: error.message, data: null },
        }
      throw error
    }
  }
  return { results, failure: null }
}
