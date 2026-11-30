import { Type } from "typebox"

import type { ThreadDataError, ThreadThinkingLevel } from "./results"

// FAP `harnesses` (sisyphuslabs/fap docs/protocol/thread-setup.mdx, "Discovering agents and models"): the agents this
// host can run a thread on, each with what it supports. omo is a FAP host whose one harness is omo itself.

export const HarnessesParams = Type.Object({
  account: Type.Optional(
    Type.Boolean({
      description:
        "Add each harness's sign-in state where it can be read without a turn; the omo harness cannot tell, so its row carries none.",
    }),
  ),
})

/** FAP's permission presets; omo's own modes add `workspace` and `ask`, which FAP does not name. */
export type HarnessPreset = "full-access" | "auto" | "accept-edits" | "read-only"

export type HarnessCapabilities = {
  readonly steer: boolean
  readonly resume: boolean
  readonly fork: boolean
  /** Absent: the harness takes no `json_schema`, so a create carrying one is refused `unsupported`. */
  readonly structured_output?: "native" | "prompted"
  readonly usage: "tokens" | "tokens+cost" | "none"
  readonly presets: readonly HarnessPreset[]
  readonly reasoning: readonly ThreadThinkingLevel[]
  readonly handover: "native" | "skill-dir" | "index"
  readonly models: "listed" | "free"
  readonly placement: "local" | "relay"
}

export type HarnessRow = {
  readonly id: string
  readonly label: string
  readonly origin: "builtin" | "external"
  readonly capabilities: HarnessCapabilities
  readonly default_model?: string
  readonly binary: string | null
  readonly version: string | null
  readonly available: boolean
  readonly route: "local" | "reach" | "relay"
}

export type HarnessesResult =
  | {
      readonly kind: "ok"
      readonly device: string
      readonly harnesses: readonly HarnessRow[]
      readonly rejected: readonly { readonly path: string; readonly reason: string }[]
    }
  | ThreadDataError
