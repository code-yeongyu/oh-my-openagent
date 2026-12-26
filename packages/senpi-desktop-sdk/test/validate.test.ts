import { afterEach, describe, expect, it } from "vitest"
import { ComputerError, connect } from "../src/index"
import { parseAxNode, parseAxSnapshot } from "../src/validate"
import { type FakePort, fakeEnginePort, interceptPort } from "./fake-port"

const ports: FakePort[] = []

afterEach(async () => {
  await Promise.all(ports.splice(0).map((port) => port.close()))
})

const PARTIAL = {
  text: '- window "Dense - Notes" [ref=e1] [... 2 more]',
  nodeCount: 1,
  truncated: true,
  generation: 1,
  complete: false,
  nodesObserved: 2,
  cuts: [{ ref: "e1", childCount: 9998 }],
}

const BUTTON = {
  ref: "e1",
  role: "button",
  nativeRole: "AXButton",
  enabled: true,
  focused: false,
  childCount: 0,
}

describe("engine reply validation", () => {
  it("#given a partial snapshot with complete false and cuts #when parsed #then it is a valid snapshot", () => {
    expect(parseAxSnapshot(PARTIAL)).toEqual({
      text: PARTIAL.text,
      nodeCount: 1,
      truncated: true,
      generation: 1,
      parent: null,
      complete: false,
      nodesObserved: 2,
      cuts: [{ ref: "e1", childCount: 9998 }],
    })
  })

  it("#given a snapshot whose complete is not a boolean #when parsed #then it is malformed", () => {
    for (const complete of ["false", 0, 1, {}, []]) {
      expect(parseAxSnapshot({ ...PARTIAL, complete })).toBeUndefined()
    }
  })

  it("#given a complete snapshot with complete true #when parsed #then complete stays true", () => {
    expect(parseAxSnapshot({ ...PARTIAL, complete: true, cuts: [] })).toMatchObject({ complete: true, cuts: [] })
  })

  it("#given an ax node with explicit false boolean optionals #when parsed #then false is kept, not rejected", () => {
    expect(parseAxNode({ ...BUTTON, subtreeTruncated: false, secure: false })).toMatchObject({
      subtreeTruncated: false,
      secure: false,
    })
  })

  it("#given an ax node with a non-boolean boolean optional #when parsed #then it is malformed", () => {
    expect(parseAxNode({ ...BUTTON, subtreeTruncated: "false" })).toBeUndefined()
    expect(parseAxNode({ ...BUTTON, secure: 0 })).toBeUndefined()
  })

  it("#given an engine that cuts a snapshot at maxNodes #when window.ax runs #then the partial snapshot is returned", async () => {
    const engine = fakeEnginePort()
    ports.push(engine)
    const port = interceptPort(engine, async (method, _params, forward) => {
      const result = await forward()
      return method === "ax.snapshot" ? PARTIAL : result
    })
    const computer = await connect({ kind: "inProcess", port })
    const code = await computer.window({ app: "Code" })

    expect(await code.ax({ maxNodes: 2 })).toMatchObject({ complete: false, cuts: [{ ref: "e1", childCount: 9998 }] })
    expect(engine.requests.at(-1)).toMatchObject({
      method: "ax.snapshot",
      params: { target: "101", opts: { maxNodes: 2 } },
    })
  })

  it("#given an engine that sends a non-boolean complete #when window.ax runs #then the call is refused as malformed", async () => {
    const engine = fakeEnginePort()
    ports.push(engine)
    const port = interceptPort(engine, async (method, _params, forward) => {
      const result = await forward()
      return method === "ax.snapshot" ? { ...PARTIAL, complete: "false" } : result
    })
    const computer = await connect({ kind: "inProcess", port })
    const code = await computer.window({ app: "Code" })
    const failure = await code.ax({ maxNodes: 2 }).catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(ComputerError)
    expect(failure).toMatchObject({
      code: "Internal",
      nothingSent: true,
      disposition: { delivery: "not_delivered", retry: "safe" },
      data: { reason: "malformed_result" },
    })
  })
})
