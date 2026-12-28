import { sampleOf } from "../../../../test-support/omo-sdk-sample-input"
import { ROOT_CALLS, type RootCallKey } from "../contract"
import { INPUT_CANARY } from "./non-disclosure-canaries"
import { LIVE_INPUTS, EXTRA_INPUTS } from "./non-disclosure-account-inputs"

export type Captured = {
  readonly key: RootCallKey
  readonly answer: unknown
  readonly branch?: "receipt" | "wait" | "plain"
}

// Which port each call touched (reach by case, design lane ruling): every port function is wrapped to record the call
// running when it was invoked.
export let running: RootCallKey | undefined
export const touches: { readonly key: RootCallKey; readonly port: string }[] = []
export function recorded<T>(value: T, port: string): T {
  if ((typeof value !== "object" && typeof value !== "function") || value === null || Array.isArray(value)) return value
  return new Proxy(value as object, {
    apply: (target, self, args) => {
      if (running !== undefined) touches.push({ key: running, port })
      return Reflect.apply(target as (...inner: unknown[]) => unknown, self, args)
    },
    get: (target, name, receiver) =>
      typeof name === "symbol" || name === "then"
        ? Reflect.get(target, name, receiver)
        : recorded(Reflect.get(target, name, receiver), `${port}.${name}`),
  }) as T
}

// The one port a boundary refusal writes through: the account namespace's declared refusal recorder (security design
// 8.2 item 4, design lane ruling M3). A refused cell that reaches any other port is named.
export const REFUSAL_RECORDER = "ports.custody.refused"
export function refusedCellsPastTheirRecorder(
  refusedKeys: Iterable<string>,
  reached: readonly { readonly key: string; readonly port: string }[],
): string[] {
  return [...refusedKeys].filter((key) => reached.some((touch) => touch.key === key && touch.port !== REFUSAL_RECORDER))
}
// Each call runs twice: with every optional field, and with the required ones only, so an optional field this release
// does not build (answered not_implemented before any port) cannot hide the core behind it.
export async function drive(key: RootCallKey, member: unknown, captured: Captured[]): Promise<void> {
  for (const optional of [true, false])
    await driveOnce(key, member, captured, {
      ...(sampleOf(ROOT_CALLS[key].input as never, INPUT_CANARY, "", optional) as object),
      ...LIVE_INPUTS[key],
    })
  for (const input of EXTRA_INPUTS[key] ?? []) await driveOnce(key, member, captured, input)
  if (key === "threads.send")
    await driveOnce(key, member, captured, { thread: INPUT_CANARY, message: INPUT_CANARY }, false)
}

// A subscription has no end of its own: with no message on its topic it runs until its deadline, so its scan bound is
// short (#16192); its answer is still the typed timeout the healthy table expects.
const OPEN_ENDED_BOUND_MS: Partial<Record<RootCallKey, number>> = { "deviceService.topics.subscribe": 250 }

async function driveOnce(
  key: RootCallKey,
  member: unknown,
  captured: Captured[],
  input: unknown,
  bounded = true,
): Promise<void> {
  running = key
  try {
    const answer = (member as (input: unknown, options: unknown) => unknown)(
      input,
      // This bounds the content scan; it is not a latency requirement on real fake-owner IPC.
      bounded
        ? { deadline_ms: Reflect.get(Object(input), "deadline_ms") ?? OPEN_ENDED_BOUND_MS[key] ?? 5_000 }
        : undefined,
    )
    if (typeof answer === "object" && answer !== null && Symbol.asyncIterator in answer) {
      for await (const event of answer as AsyncIterable<unknown>) captured.push({ key, answer: event })
      return
    }
    captured.push({
      key,
      answer: await answer,
      ...(key === "threads.read"
        ? {
            branch: Reflect.has(Object(input), "delivery_id")
              ? ("receipt" as const)
              : Reflect.has(Object(input), "wait_ms")
                ? ("wait" as const)
                : ("plain" as const),
          }
        : {}),
    })
  } catch (error) {
    captured.push({ key, answer: error })
  } finally {
    running = undefined
  }
}
