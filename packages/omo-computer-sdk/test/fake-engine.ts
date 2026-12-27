import type { ActionReport } from "@oh-my-opencode/omo-computer-protocol"

import { type ComputerEngine, EngineRefusal } from "../src/index.ts"

const NOT_SENT = { delivery: "not_delivered", retry: "safe" } as const

/** The engine's cell rules in memory: a click needs a frame, and a refusal blocks input until an observe. */
export function fakeEngine() {
  const delivered: string[] = []
  const auditIds: string[] = []
  let framed = false
  let blocked = false
  let generation = 0

  function admit() {
    if (blocked) throw new EngineRefusal({ code: "ControlRequired", reason: "needs_observe", disposition: NOT_SENT })
  }

  function deliver(input: string): ActionReport {
    delivered.push(input)
    auditIds.push(`fake-${auditIds.length + 1}`)
    return {
      auditIds: auditIds.slice(-1),
      disposition: { delivery: "delivered_unverified", retry: "unsafe" },
      effect: "unverifiable",
      route: "background_window",
      evidence: [],
      observation: { untrustedText: true },
    }
  }

  const engine: ComputerEngine = {
    backend: "fake",
    async request(step) {
      switch (step.method) {
        case "displays":
          return []
        case "capture":
          framed = true
          return JSON.parse('{"frameId":"fake"}')
        case "observe":
          blocked = false
          return JSON.parse(`{"generation":${++generation},"cuts":[]}`)
        case "typeText":
          admit()
          return deliver(`text ${step.params.text}`)
        case "click":
          admit()
          if (framed) return deliver("click")
          blocked = true
          throw new EngineRefusal({
            code: "InvalidCoordinateFrame",
            reason: "frame_required",
            disposition: NOT_SENT,
            observation: { generation: ++generation },
          })
        default:
          throw new TypeError(`The corpus does not use ${step.method}`)
      }
    },
  }
  return { engine, delivered: async () => delivered, audited: async () => auditIds }
}
