import { describe, expect, test } from "bun:test"
import { findRawTlsClients } from "./no-raw-tls-client"
import { BY_NAME_ID, WHOLE_VALUE_ID } from "./no-raw-tls-client-whole-value"

// The runtime global handed over as a whole value (#15162). The scope-aware scan treats a function parameter as never
// being the runtime global; that holds only while the runtime global is never passed on whole, so every such flow is a
// hit, allowlisted like any other.
const wholeValueHits = (source: string): string[] =>
  findRawTlsClients(source, "probe.ts")
    .filter((hit) => hit.id === WHOLE_VALUE_ID || hit.id === BY_NAME_ID)
    .map((hit) => hit.text)

describe("the runtime global used as a whole value", () => {
  test.each([
    ["a call argument", "function f(e, t) { return t } f(1, Bun)", "Bun"],
    ["a constructor argument", "new Client(Bun)", "Bun"],
    ["the runtime member of a global-object alias, as an argument", "var X = globalThis; f(1, X.Bun)", "X.Bun"],
    ["a global-object property, as an argument", "f(globalThis.Bun)", "globalThis.Bun"],
    ["a property value", "const options = { runtime: Bun }", "Bun"],
    ["a shorthand property", "const o = { Bun }", "Bun"],
    ["an array element", "const list = [Bun]", "Bun"],
    ["a spread element", "f(...[Bun])", "Bun"],
    ["a return value", "function g() { return Bun }", "Bun"],
    ["an arrow body", "const g = () => Bun", "Bun"],
    ["an assignment to a property", "holder.runtime = Bun", "Bun"],
    ["an operand of a logical expression", "if (globalThis.Deno || globalThis.Bun) start()", "globalThis.Bun"],
    ["a logical expression bound to a variable", "const runtime = globalThis.Deno || globalThis.Bun", "globalThis.Bun"],
    ["a nullish fallback", "use(options.runtime ?? Bun)", "Bun"],
    ["the target of Object.defineProperty", 'Object.defineProperty(Bun, "secrets", { value: stub })', "Bun"],
  ])("#given the runtime global as %s #then it is a hit", (_flow, source, text) => {
    expect(wholeValueHits(source)).toEqual([text])
  })

  test.each([
    ["a member read", "const s = Bun.secrets"],
    ["a member call", "Bun.file(path)"],
    ["a global-object alias member call", "var X = globalThis; X.Bun.spawn(cmd)"],
    ["a typeof test", 'if (typeof Bun !== "undefined") start()'],
    ["a typeof test of the global-object property", 'const has = typeof globalThis.Bun < "u"'],
    ["a tracked local alias", "const runtime = Bun; runtime.file(path)"],
    ["a reassigned tracked local alias", "let runtime; runtime = Bun; runtime.file(path)"],
    ["a type position", "type R = typeof Bun; let r: R"],
    ["a property name", "const o = { Bun: 1 }; o.Bun"],
    ["a shadowing parameter", "function f(Bun) { return Bun }"],
    ["a parameter default", "function f(runtime = Bun) { return runtime.file(path) }"],
    ["a negation", "if (!Bun) fallback()"],
    ["a comparison", "const missing = Bun === undefined"],
    ["a branch condition", "if (Bun) start()"],
    ["a conditional's test", "const v = Bun ? 1 : 2"],
    ["a property signature name", "interface Runtime { Bun?: unknown }"],
    ["a declaration name", "declare const enum Bun { A }"],
  ])("#given %s #then it is not a whole-value hit", (_case, source) => {
    expect(wholeValueHits(source)).toEqual([])
  })

  test.each([
    ["a property descriptor", 'Object.getOwnPropertyDescriptor(globalThis, "Bun").value.connect(o)'],
    ["a global-object alias and the runtime name", 'var X = globalThis; read(X, "Bun").connect(o)'],
  ])(
    "#given the global object handed to a call with the runtime's name, through %s #then the call is a hit",
    (_case, source) => {
      expect(wholeValueHits(source)).toHaveLength(1)
    },
  )

  test("#given Reflect.get of the runtime global from the global object #then the read is followed, not counted again", () => {
    expect(wholeValueHits('Reflect.get(globalThis, "Bun").file(path)')).toEqual([])
  })

  test("#given the connect member handed over #then it stays a Bun.connect hit", () => {
    const hits = findRawTlsClients("f(Bun.connect)", "probe.ts")
    expect(hits.map((hit) => hit.id)).toEqual(["Bun.connect reference"])
  })

  test("#given a factory of the SDK bundle's shape called with the runtime global #then the call site is the hit", () => {
    const source = "function UZ(e, t) { const d = () => (t.connect ?? Qy)({}) } UZ(sender, Bun)"
    expect(wholeValueHits(source)).toEqual(["Bun"])
  })
})
