/**
 * An rpc host refusal that carries a `sessionText` (senpi-task `socket-auth.ts` RpcIdentityError): a dial refused for the
 * host's identity or its key record. Read by shape, since the thread client runs in its own bundle.
 */
export function isIdentityRefusal(
  error: unknown,
): error is Error & { readonly code: string; readonly sessionText: string } {
  return (
    error instanceof Error &&
    "code" in error &&
    typeof error.code === "string" &&
    "sessionText" in error &&
    typeof error.sessionText === "string"
  )
}

/**
 * #15636: a host on this device that took the connection and did not answer within the call's budget (senpi-task
 * `socket-client.ts`). Read by its message, since the thread client runs in its own bundle.
 */
export function isHostTimeout(error: unknown): boolean {
  return error instanceof Error && error.message === "thread RPC request timed out"
}
