import { RpcHostRunner } from "../../rpc-host"
import type { RpcChildHandle, RpcRunnerSpec } from "../../types"

/** A runner that can close every child handle it returned: a handle left open keeps asking its host for its state. */
export class ClosingHostRunner extends RpcHostRunner {
  readonly #handles: RpcChildHandle[] = []

  override async start(spec: RpcRunnerSpec): Promise<RpcChildHandle> {
    const handle = await super.start(spec)
    this.#handles.push(handle)
    return handle
  }

  async closeHandles(): Promise<void> {
    for (const handle of this.#handles.splice(0)) await handle.dispose()
  }
}
