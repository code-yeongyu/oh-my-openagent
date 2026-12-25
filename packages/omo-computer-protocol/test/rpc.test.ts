import { expect, test } from "vitest"

import { decodeLine, encodeRequest, RpcError } from "../src/index.ts"

const encoder = new TextEncoder()
const decode = (text: string) => decodeLine(encoder.encode(text))

test("the request limit counts UTF-8 bytes and admits a line of exactly that size", () => {
  const params = { target: "101", text: '\u754c\n"' }
  const line = encodeRequest(7, "typeText", params, { maxRequestBytes: 1024 })
  expect(JSON.parse(line)).toEqual({ jsonrpc: "2.0", id: 7, method: "typeText", params })
  expect(line.indexOf("\n")).toBe(line.length - 1)
  const bytes = encoder.encode(line).byteLength - 1
  expect(encodeRequest(7, "typeText", params, { maxRequestBytes: bytes })).toBe(line)
  expect(() => encodeRequest(7, "typeText", params, { maxRequestBytes: bytes - 1 })).toThrow(
    expect.objectContaining({ code: "request_too_large" }),
  )
})

test("replies decode to a result, a refusal or a notification", () => {
  expect(decode('{"jsonrpc":"2.0","id":1,"result":null}')).toEqual({ kind: "result", id: 1, result: null })
  expect(decode('{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Parse error"}}')).toEqual({
    kind: "refusal",
    id: null,
    rpcCode: -32700,
    data: {},
  })
  expect(decode('{"jsonrpc":"2.0","method":"audit","params":{}}')).toEqual({ kind: "notification", method: "audit" })
})

test.each([
  "",
  "[]",
  '{"id":1,"result":null}',
  '{"jsonrpc":"2.0","id":1}',
  '{"jsonrpc":"2.0","id":"1","result":null}',
  '{"jsonrpc":"2.0","id":1,"result":null,"error":{"code":1}}',
  '{"jsonrpc":"2.0","id":1,"error":"no"}',
])("a malformed line %# is refused", (line) => {
  expect(() => decode(line)).toThrow(RpcError)
})

test("a line that is not UTF-8 is refused", () => {
  expect(() => decodeLine(new Uint8Array([0x22, 0xff, 0x22]))).toThrow(RpcError)
})
