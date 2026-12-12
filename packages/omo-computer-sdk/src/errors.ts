export type RefusalReason =
  | "empty_chain"
  | "unknown_method"
  | "host_only"
  | "test_only"
  | "chain_too_long"
  | "no_target"
  | "arg_bytes"
  | "reply_bytes"
  | "call_budget"
  | "abi_mismatch"
  | "engine_gone"

/** A call the SDK refused at the `tool.computer` boundary; nothing reached the engine. */
export class ComputerRefusal extends Error {
  override readonly name = "ComputerRefusal"
  readonly reason: RefusalReason
  readonly method: string | undefined
  constructor(reason: RefusalReason, message: string, method?: string) {
    super(message)
    this.reason = reason
    this.method = method
  }
}

/** A helper the engine answered with an error; `data` carries its code, disposition and hint. */
export class ComputerStepError extends Error {
  override readonly name = "ComputerStepError"
  readonly code: string
  readonly method: string
  readonly rpcCode: number
  readonly data: Readonly<Record<string, unknown>> | null
  constructor(method: string, rpcCode: number, message: string, data: Readonly<Record<string, unknown>> | null) {
    super(message)
    this.method = method
    this.rpcCode = rpcCode
    this.data = data
    const code = data?.["code"]
    this.code = typeof code === "string" ? code : String(rpcCode)
  }
}
