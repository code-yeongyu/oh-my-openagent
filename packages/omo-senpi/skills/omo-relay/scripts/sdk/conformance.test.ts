import { expect, test } from "bun:test"
import type { BunshinClient, StandaloneMachine } from "../../../../vendor/bunshin-ts/types/bunshin-ts/src/types.d.ts"
import type {
  ThreadListInput,
  ThreadReadInput,
  ThreadSendInput,
} from "../../../../src/components/thread/contracts/param-types.ts"
import type { FleetPort, ThreadListOptions, ThreadReadOptions, ThreadSendOptions } from "./ports.ts"

// The shipped bundle carries no declarations, so this compile-time check is what ties FleetPort to the
// vendored client: if the client's shape moves, `bun check` on this skill's tsconfig fails here.
const asFleetPort = (client: BunshinClient): FleetPort<StandaloneMachine> => client

// Compile-time checks tying the skill SDK's thread option shapes to the live thread tool contracts
// (including both directions on keys so newly added states or required steer/read options cannot silently drift).
const asThreadListInput = (options: ThreadListOptions): ThreadListInput => {
  const { state, ...rest } = options
  return { ...rest, ...(state === undefined ? {} : { state: [...state] }) }
}
const asThreadListOptions = (input: ThreadListInput): ThreadListOptions => input
const asThreadReadInput = (thread: string, options: ThreadReadOptions): ThreadReadInput => ({ ...options, thread })
const asThreadReadOptions = (input: Omit<ThreadReadInput, "thread">): ThreadReadOptions => input
const asThreadSendInput = (thread: string, message: string, options: ThreadSendOptions): ThreadSendInput => ({
  ...options,
  thread,
  message,
})
const asThreadSendOptions = (input: Omit<ThreadSendInput, "thread" | "message">): ThreadSendOptions => input

test("#given the vendored fleet client type #when used as the helpers' fleet port #then it is assignable", () => {
  expect(typeof asFleetPort).toBe("function")
})

test("#given the thread tool param contracts #when mapped to and from skill SDK options #then both directions stay aligned", () => {
  expect(typeof asThreadListInput).toBe("function")
  expect(typeof asThreadListOptions).toBe("function")
  expect(typeof asThreadReadInput).toBe("function")
  expect(typeof asThreadReadOptions).toBe("function")
  expect(typeof asThreadSendInput).toBe("function")
  expect(typeof asThreadSendOptions).toBe("function")
})
