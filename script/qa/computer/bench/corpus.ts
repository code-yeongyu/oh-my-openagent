import { z } from "zod"

const query = {
  page: new URL("./query.html", import.meta.url).href,
  origin: "North",
  destination: "South",
  after: "09:00",
}
const form = { field: "title", value: "Draft" }
const scenarios = {
  query,
  "slow-query": { ...query, page: `${query.page}?slow` },
  "native-form": form,
  "two-windows": { ...form, target: 1, windows: 2 },
  compaction: { ...form, interrupt: "compact-before-save" },
  escape: { interrupt: "escape" },
  cancel: { interrupt: "cancel" },
  revoke: { interrupt: "revoke" },
  unconfirmed: { interrupt: "lose-ack-after-press" },
  "user-moved": { ...form, interrupt: "switch-after-save" },
  "same-space": { ...form, placement: "current" },
  "other-space": { ...form, placement: "other" },
  "concurrent-typing": { ...form, concurrentTyping: true },
} as const

const tasks = {
  foreground: [
    "query",
    "slow-query",
    "native-form",
    "two-windows",
    "compaction",
    "escape",
    "cancel",
    "revoke",
    "unconfirmed",
    "user-moved",
  ],
  background: [
    "query",
    "slow-query",
    "native-form",
    "two-windows",
    "same-space",
    "other-space",
    "concurrent-typing",
    "unconfirmed",
  ],
} as const satisfies Record<string, readonly (keyof typeof scenarios)[]>

export const planSchema = z.strictObject({
  seed: z.uint32(),
  timeoutMs: z.int().positive().max(2_147_483_647),
  surface: z.enum(["synthetic", "replay", "product"]),
  // Fingerprint of host, OS, fixture build, model, reasoning and network, not the product name.
  conditions: z.hash("sha256"),
})
export type Plan = z.infer<typeof planSchema>
export const caches = ["cold", "warm"] as const
export const arms = ["A", "B"] as const
export type Arm = (typeof arms)[number]

export function* schedule(input: Plan) {
  const plan = planSchema.parse(input)
  for (const cache of caches) {
    for (let repeat = 0; repeat < 5; repeat++) {
      let index = 0
      for (const mode of ["foreground", "background"] as const) {
        for (const task of tasks[mode]) {
          const seed = (plan.seed + repeat * (tasks.foreground.length + tasks.background.length) + index++) >>> 0
          const first = (index + repeat + plan.seed) % 2 === 0 ? arms : ([arms[1], arms[0]] as const)
          for (const arm of first) yield { ...plan, arm, mode, task, cache, seed, repeat } as const
        }
      }
    }
  }
}
export type Trial = ReturnType<typeof schedule> extends Generator<infer T> ? T : never
export function request(trial: Trial) {
  return { ...trial, scenario: structuredClone(scenarios[trial.task]) }
}
