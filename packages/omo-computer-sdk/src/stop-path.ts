import {
  isFields,
  type MethodName,
  type MethodParams,
  type StopPathStartParams,
} from "@oh-my-opencode/omo-computer-protocol"

import { EngineRefusal, EngineTransportError, NOT_SENT } from "./errors.ts"

export const STOP_STATUS = "stopPath.status"

interface StopConnection {
  /** No call is under way that the user could stop. */
  readonly isIdle: boolean
  call<M extends MethodName>(method: M, params: Readonly<MethodParams[M]>, signal?: AbortSignal): Promise<unknown>
  fail(code: "COMPUTER_PROTOCOL_ERROR", message: string): void
}

/** What became of the user's stop when they took it back. One that `stands` may be newer than their word. */
export type StopLift = "none" | "lifted" | "stands"

/**
 * An engine that cannot hear the user's stop key refuses every input by itself, and says why in `diagnose`. It still
 * reads, so the start goes on.
 */
export async function armStopPath(connection: StopConnection, params: StopPathStartParams): Promise<void> {
  try {
    await connection.call("stopPath.start", params)
  } catch (error) {
    if (!(error instanceof EngineRefusal && error.code === "StopPathUnavailable")) throw error
  }
}

export async function isStopped(connection: StopConnection, signal?: AbortSignal): Promise<boolean> {
  return suspended(connection, await connection.call(STOP_STATUS, {}, signal))
}

/**
 * The user takes their stop back. `takeBack` ends what the host still holds as allowed; it runs before the engine takes
 * input again, and only when there is a stop. A stop met while a call was running may be newer than the user's word, so
 * it stands, and so does one the engine heard only with the request.
 */
export async function liftStop(
  connection: StopConnection,
  token: string,
  takeBack: () => Promise<void>,
  signal?: AbortSignal,
): Promise<StopLift> {
  const { isIdle } = connection
  if (!(await isStopped(connection, signal))) return "none"
  await takeBack()
  if (!isIdle) return "stands"
  return suspended(connection, await connection.call("stopPath.resume", { token })) ? "stands" : "lifted"
}

function suspended(connection: StopConnection, status: unknown): boolean {
  if (isFields(status) && typeof status.suspended === "boolean") return status.suspended
  connection.fail("COMPUTER_PROTOCOL_ERROR", "The engine answered for its stop key with another shape")
  throw new EngineTransportError("COMPUTER_PROTOCOL_ERROR", "The engine answered for its stop key badly", NOT_SENT)
}
