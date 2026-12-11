import type {
  OpenedHostSession,
  HostSessionCommand,
  HostSessionParked,
  HostSessionClosed,
  HostSessionReplaced,
  HostSessionClientOptions,
} from "./session-client-contract"
import type { RpcSessionState, RpcTransportGoneError } from "@code-yeongyu/senpi"
import { log } from "@oh-my-opencode/utils"

import type { SenpiHostProtocolInfo } from "../../lazy/senpi-barrel"
import type { AutoAnswerableUiRequest } from "../rpc/ui-auto-answer"
import { ChildParentLink } from "../parent-link"
import type { ChildEventListener, RpcEntriesResult, RpcSwitchSessionResult } from "../types"
import { createChildExtensionEvents } from "../child-extension-events"
import { SESSION_PARKED_CAUSE } from "./exit-mapping"
import { dispatchHostCommand } from "./host-command-dispatch"
import { hostClientPorts } from "./session-client-ports"
import type { HostPendingInputs, HostRpcClient, HostSessionOpenInput } from "./session-transport"
import {
  HostSessionDetachedError,
  isAgentSessionEvent,
  isRoutedTo,
  parseControlRecord,
  type HostControlRecord,
} from "./session-wire"
import { hostTaskParentWireOf } from "./task-parent-wire"
import type { TaskParentWire } from "../task-parent-control"
import { confirmHostSessionAbsent } from "./session-close-proof"
import { openHostSessionConnection } from "./session-client-opening"
import { reapplyPermissionPreset, type PermissionPushPorts } from "./permission-push"

/**
 * ONE senpi `RpcClient` per child, over the machine-wide daemon's public socket. The client probes
 * the daemon per child (never a cached answer), opens the child's session, filters every frame down
 * to that session's routing handle, auto-answers extension UI requests so a headless child never
 * blocks on a human, and surfaces park/close/transport-loss as typed signals. It never retries a
 * held session path and never signals a process - a daemon session has no pid of its own.
 *
 * The engine's `RpcClient` exposes no raw-command seam, so the protocol probe rides its own
 * short-lived connection to the same socket; `instanceId` is informational (records key liveness on
 * the session path, never on the instance).
 */
export class HostSessionClient {
  readonly extensionEvents = createChildExtensionEvents()
  readonly onExtensionEvent = this.extensionEvents.subscribe
  readonly socketPath: string
  readonly transportGone: Promise<RpcTransportGoneError>
  private readonly ports: PermissionPushPorts
  private readonly transportLoss = Promise.withResolvers<RpcTransportGoneError>()
  private readonly eventListeners = new Set<ChildEventListener>()
  private readonly parkedListeners = new Set<(event: HostSessionParked) => void>()
  private readonly closedListeners = new Set<(event: HostSessionClosed) => void>()
  private readonly replacedListeners = new Set<(event: HostSessionReplaced) => void>()
  private client: HostRpcClient | undefined
  private routingId: string | undefined
  private identity: SenpiHostProtocolInfo | undefined
  private reattached = false
  private confirmingClose = false
  private transportLost = false
  private openInput: HostSessionOpenInput | undefined
  private detachments = 0
  private readonly parent: ChildParentLink

  constructor(options: HostSessionClientOptions) {
    this.socketPath = options.socketPath
    this.parent = options.parent ?? new ChildParentLink("host-child")
    this.ports = hostClientPorts(options)
    this.transportGone = this.transportLoss.promise
  }

  /** The live routing handle, or undefined once the session was parked, closed or dropped. */
  get sessionId(): string | undefined {
    return this.routingId
  }

  /** Whether the last successful open re-joined a session that was still live on the host. */
  get attached(): boolean {
    return this.reattached
  }

  get instanceId(): string | undefined {
    return this.identity?.instanceId
  }

  get engineVersion(): string | undefined {
    return this.identity?.engineVersion
  }

  async open(input: HostSessionOpenInput): Promise<OpenedHostSession> {
    this.openInput = this.parent.named(input)
    const detachmentsAtOpen = this.detachments
    const { opened, identity } = await openHostSessionConnection(this.openInput, {
      ...this.ports,
      onDisconnect: (error) => this.handleTransportLoss(error),
      onEvent: (record) => this.ingest(record),
      bindClient: (client) => {
        // detach() ran while this open was dialing and had nothing to stop: binding now would leave a live
        // connection on a released client that no teardown ever ends.
        if (client !== undefined && this.detachments !== detachmentsAtOpen) return false
        this.client = client
        return true
      },
    })
    this.identity = identity
    this.routingId = opened.sessionId
    this.reattached = opened.attached ?? false
    this.parent.follow((preset) => this.pushPermissionPreset(preset))
    return {
      sessionId: opened.sessionId,
      attached: this.reattached,
      instanceId: identity.instanceId,
      engineVersion: identity.engineVersion,
    }
  }

  // Every Promise-returning command is async so a detached connection rejects; callers guard them with .catch() (#8462).
  async send(command: HostSessionCommand): Promise<void> {
    if (command.type === "abort") this.parent.turnAborted()
    return dispatchHostCommand(this.connected(command.type), this.routingId, command)
  }

  taskParentWire(): TaskParentWire {
    return hostTaskParentWireOf(this.connected("task_parent"))
  }

  async getState(): Promise<RpcSessionState> {
    return this.connected("get_state").getState()
  }

  async getAvailableModels(): ReturnType<HostRpcClient["getAvailableModels"]> {
    return this.connected("get_available_models").getAvailableModels()
  }

  async getEntries(since?: string): Promise<RpcEntriesResult> {
    return this.connected("get_entries").getEntries(since)
  }

  async getPendingInputs(knownClientMessageIds: readonly string[]): Promise<HostPendingInputs | undefined> {
    const client = this.connected("get_pending_inputs")
    return client.getPendingInputs === undefined ? undefined : client.getPendingInputs(knownClientMessageIds)
  }

  async switchSession(sessionPath: string): Promise<RpcSwitchSessionResult> {
    return this.connected("switch_session").switchSession(sessionPath)
  }

  onEvent(listener: ChildEventListener): () => void {
    this.eventListeners.add(listener)
    return () => this.eventListeners.delete(listener)
  }

  onParked(listener: (event: HostSessionParked) => void): () => void {
    this.parkedListeners.add(listener)
    return () => this.parkedListeners.delete(listener)
  }

  onClosed(listener: (event: HostSessionClosed) => void): () => void {
    this.closedListeners.add(listener)
    return () => this.closedListeners.delete(listener)
  }

  onReplaced(listener: (event: HostSessionReplaced) => void): () => void {
    this.replacedListeners.add(listener)
    return () => this.replacedListeners.delete(listener)
  }

  /** End the session on the host (`close_session`), then drop this child's connection. */
  async close(): Promise<boolean> {
    this.extensionEvents.clear()
    this.parent.close()
    const client = this.client
    const routingId = this.routingId
    // Keep the transport reachable by detach() while close_session is in flight. A bounded
    // handle teardown can give up waiting for its acknowledgement and must still release it.
    this.routingId = undefined
    if (client === undefined) return false
    let answered = false
    let lost = false
    try {
      if (routingId !== undefined) {
        // A host that stops with the close in flight must settle it at the transport loss, not at
        // the engine's 30 s request deadline (#11642).
        answered = await Promise.race([
          client.closeSession(routingId).then(() => true),
          this.transportGone.then(() => false),
        ])
      }
    } finally {
      lost = !answered && this.transportLost
      if (this.client === client) this.client = undefined
      // A stop failure after the host answered must not erase that answer (omo#11765); after a
      // transport loss there is no connection left to release, so its stop failure is not one either.
      await client.stop().catch((error: unknown) => {
        if (answered) {
          log("senpi-task host session client stop failed after an answered close", {
            socket: this.socketPath,
            error: String(error),
          })
          return
        }
        if (!lost) throw error
      })
    }
    return answered
  }

  /** Only a live post-close host listing releases ownership; ACKs and frames are not proof. */
  async closeConfirmed(): Promise<void> {
    const client = this.connected("close_session")
    const routingId = this.routingId
    if (routingId === undefined) throw new HostSessionDetachedError("close_session")
    this.confirmingClose = true
    try {
      await confirmHostSessionAbsent(client, routingId, () => this.client === client)
      this.extensionEvents.clear()
      this.client = undefined
      this.routingId = undefined
      await client.stop()
    } finally {
      // A failed confirm must not ignore later closed/parked frames for this client's remaining
      // life: only frames that arrive while a confirm is actually in flight are ours (#11347).
      this.confirmingClose = false
    }
  }

  /** Drop the connection and leave the session running on the daemon (retained, attachments 0). */
  async detach(): Promise<void> {
    this.detachments += 1
    this.extensionEvents.clear()
    this.parent.close()
    const client = this.client
    this.client = undefined
    this.routingId = undefined
    this.eventListeners.clear()
    await client?.stop()
  }

  private connected(operation: string): HostRpcClient {
    const client = this.client
    if (client === undefined) throw new HostSessionDetachedError(operation)
    return client
  }

  private ingest(record: unknown): void {
    if (!isRoutedTo(record, this.routingId)) return
    if (this.extensionEvents.ingest(record)) return
    const control = parseControlRecord(record)
    if (control === undefined) {
      if (isAgentSessionEvent(record)) for (const listener of this.eventListeners) listener(record)
      return
    }
    this.handleControl(control)
  }

  private handleControl(control: HostControlRecord): void {
    switch (control.type) {
      case "extension_ui_request":
        this.answerUi(control)
        return
      case "session_parked": {
        if (this.confirmingClose) return
        const sessionId = this.routingId ?? control.sessionId
        this.routingId = undefined
        try {
          for (const listener of this.parkedListeners)
            listener({ sessionId, sessionPath: control.sessionPath, reason: SESSION_PARKED_CAUSE })
        } finally {
          this.releaseEndedSession()
        }
        return
      }
      case "session_closed": {
        if (this.confirmingClose) return
        const sessionId = this.routingId ?? control.sessionId ?? ""
        this.routingId = undefined
        try {
          for (const listener of this.closedListeners) listener({ sessionId, reason: control.reason })
        } finally {
          this.releaseEndedSession()
        }
        return
      }
      case "session_replaced": {
        // The host keeps the routing handle live across the swap: the child follows the new
        // identity instead of ending, and the next reattach reopens the NEW transcript (F9).
        const sessionId = this.routingId ?? control.sessionId ?? ""
        for (const listener of this.replacedListeners) {
          listener({ sessionId, durableSessionId: control.durableSessionId, sessionFile: control.sessionFile })
        }
        return
      }
      default:
        unreachable(control)
    }
  }

  // Notify the handle first so it marks itself parked/exited before the client goes; the engine's
  // deliberate stop() never fires onDisconnect, so this release cannot start a recovery attach.
  // Detach only this session's client; retained transcripts and sibling attach holds stay intact.
  private releaseEndedSession(): void {
    void this.detach().catch((error: unknown) => {
      log("senpi-task ended host session detach failed", { socket: this.socketPath, error: String(error) })
    })
  }

  // Never awaited, so a UI request cannot hold up the record stream or a command in flight: a forwardable dialog
  // waits for the parent's answer (#6189 F2d), anything else gets the deny/cancel default at once.
  private answerUi(request: AutoAnswerableUiRequest & Readonly<Record<string, unknown>>): void {
    this.parent.answer(request, async (answer) => {
      await this.client?.sendExtensionUIResponse(answer)
    })
  }

  private async pushPermissionPreset(preset: string): Promise<void> {
    if (this.openInput === undefined || this.routingId === undefined)
      throw new HostSessionDetachedError("set_permission_preset")
    await reapplyPermissionPreset({ ...this.openInput, permissionPreset: preset }, this.ports)
  }

  private handleTransportLoss(error: RpcTransportGoneError): void {
    this.parent.close()
    this.routingId = undefined
    this.client = undefined
    this.transportLost = true
    this.transportLoss.resolve(error)
  }
}

function unreachable(value: never): never {
  throw new Error(`unhandled host session command: ${JSON.stringify(value)}`)
}
