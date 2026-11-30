// Desktop main in miniature, as it stands right after a fresh sign-in: it records the signed-in generation durably (the
// record the engine's boundary re-reads before every effect), describes the device on the private memory-sync channel,
// signs and unseals with the device's keys, and carries each service call to the sync service over HTTP with the
// device's token, on the routes the CLI's own adapters use (desktop #5183, account-transport-api v11).

import { mkdir, writeFile } from "node:fs/promises"
import { dirname } from "node:path"

import { syncRequestHeaders } from "../../memory-core/src/sync/contract-version"
import { b64urlOfHex, createHttpTransport } from "../../memory-core/src/sync/engine/adapters/http-transport"
import type { AppendRequest } from "../../memory-core/src/sync/engine/ports"
import type { DeviceKeyring, DeviceKeyringSignRequest, WrapBinding } from "../../memory-core/src/sync/keyring-port"
import { credentialLockPaths } from "../../omo-opencode/src/cli/service-auth/credential-lock"
import type { DesktopSyncEngineWire } from "../../omo-senpi/src/components/memory/desktop-sync/desktopSyncAccount"
import {
  type DesktopSyncEvent,
  DesktopSyncRefused,
} from "../../omo-senpi/src/components/memory/desktop-sync/desktopSyncProtocol"

const CHILD = "engine"

type ServiceReply =
  | { readonly kind: "json"; readonly status: number; readonly body: unknown }
  | { readonly kind: "bytes"; readonly status: number; readonly bytes: Uint8Array }

export async function signInDesktop(options: {
  readonly home: string
  readonly serviceOrigin: string
  readonly token: string
  readonly account: string
  readonly serviceDeviceId: string
  readonly keyring: DeviceKeyring
  readonly devices: () => readonly unknown[]
}): Promise<DesktopSyncEngineWire> {
  const publicKeys = options.keyring.publicKeys()
  const descriptor = {
    genesis: "unsupported",
    rpId: null,
    userName: null,
    serviceOrigin: options.serviceOrigin,
    accountId: options.account,
    serviceDeviceId: options.serviceDeviceId,
    syncPrincipalId: options.keyring.principal().id,
    generation: "generation-1",
    incarnation: "incarnation-1",
    publicKeys,
  }
  const record = credentialLockPaths(options.serviceOrigin, options.home).desktopRecord
  await mkdir(dirname(record), { recursive: true })
  await writeFile(
    record,
    JSON.stringify({
      version: 1,
      state: "active",
      generation: descriptor.generation,
      incarnation: descriptor.incarnation,
      accountId: options.account,
      serviceDeviceId: options.serviceDeviceId,
      publicKeys,
    }),
  )

  const lifetime = new AbortController()
  const listeners = new Set<(event: DesktopSyncEvent) => void>()
  const streams = new Map<string, () => void>()
  let handles = 0
  const emit = (event: DesktopSyncEvent) => {
    for (const listener of listeners) listener(event)
  }
  const device = encodeURIComponent(options.serviceDeviceId)

  const http = async (method: string, path: string, body?: unknown): Promise<ServiceReply> => {
    const headers: Record<string, string> = syncRequestHeaders(options.token)
    let payload: string | Uint8Array | undefined
    if (body instanceof Uint8Array) payload = body
    else if (body !== undefined) {
      headers["content-type"] = "application/json"
      payload = JSON.stringify(body)
    }
    const response = await fetch(`${options.serviceOrigin}${path}`, {
      method,
      headers,
      ...(payload === undefined ? {} : { body: payload }),
    })
    if ((response.headers.get("content-type") ?? "").includes("application/json"))
      return { kind: "json", status: response.status, body: await response.json() }
    if (response.status === 204 || !response.ok) return { kind: "json", status: response.status, body: null }
    return { kind: "bytes", status: response.status, bytes: new Uint8Array(await response.arrayBuffer()) }
  }

  const service = async (handle: string, data: Readonly<Record<string, unknown>>): Promise<ServiceReply> => {
    const id = encodeURIComponent(String(data["id"] ?? ""))
    switch (data["op"]) {
      case "listKeys":
        return http("GET", "/v1/sync/keys")
      case "listEntries":
        return http("GET", "/v1/sync/entries?after=0")
      case "listEntriesAfter":
        return http("GET", `/v1/sync/entries?after=${Number(data["after"])}`)
      case "listRecoveryWraps":
        return http("GET", "/v1/sync/recovery-wraps")
      case "state":
        return http("GET", "/v1/sync/state")
      case "appendKeys":
        return http("PUT", "/v1/sync/keys", data["request"])
      case "recoveryJoin":
        return http("POST", "/v1/sync/recovery/join", data["request"])
      case "openPending":
        return http("PUT", "/v1/sync/pending", { account: options.account, commitment: data["commitment"] })
      case "readPending":
        return http("GET", `/v1/sync/pending/${id}`)
      case "listPending":
        return http("GET", "/v1/sync/pending")
      case "answerPending":
        return http("POST", `/v1/sync/pending/${id}/answer`, {
          principal: data["principal"],
          approver_nonce: data["nonce"],
        })
      case "revealPending":
        return http("POST", `/v1/sync/pending/${id}/reveal`, {
          principal: data["principal"],
          joining_nonce: data["nonce"],
        })
      case "setAccountSync":
        return http("PUT", "/v1/account/sync", { enabled: data["enabled"] })
      case "setDeviceSync":
        return http("PUT", `/v1/devices/${device}/sync`, { enabled: data["enabled"] })
      case "disableDeviceSync": {
        const confirmed = await http("POST", "/v1/confirm", {
          action: "sync.disable_device",
          target: options.serviceDeviceId,
        })
        if (confirmed.kind !== "json" || confirmed.status !== 200) return confirmed
        const { token } = confirmed.body as { readonly token: string }
        return http("PUT", `/v1/devices/${device}/sync`, { enabled: false, confirmToken: token })
      }
      case "devices":
        return { kind: "json", status: 200, body: { devices: options.devices() } }
      case "pull": {
        const state = await http("GET", "/v1/sync/state")
        if (state.kind !== "json" || state.status !== 200) return state
        const batches = await http("GET", `/v1/sync/batches?after=${Number(data["after"])}`)
        if (batches.kind !== "json" || batches.status !== 200) return batches
        return { kind: "json", status: 200, body: { state: state.body, batches: batches.body, limit: data["limit"] } }
      }
      case "download":
        return http("GET", `/v1/sync/objects/${String(data["objectId"])}`)
      case "reserve":
        return http("POST", "/v1/sync/uploads", {
          kind: "batch",
          bytes: data["size"],
          sha256: b64urlOfHex(String(data["digest"])),
        })
      case "upload":
        return http("PUT", `/v1/sync/uploads/${String(data["uploadId"])}`, data["ciphertext"])
      case "append": {
        const request = data["request"] as AppendRequest
        return http("POST", "/v1/sync/batches", {
          ...(request.inline === undefined
            ? { upload_id: request.uploadId }
            : { inline: Buffer.from(request.inline).toString("base64url") }),
          digest: b64urlOfHex(request.digest),
          base_seq: request.baseSeq,
          idempotency_key: request.batchId,
          epoch: request.epoch,
          link: request.link,
          record_sig: request.recordSig,
        })
      }
      case "subscribe": {
        const transport = createHttpTransport({ baseUrl: options.serviceOrigin, token: () => options.token })
        streams.set(
          handle,
          transport.subscribe({
            onAdvanced: (head) => emit({ event: "advanced", child: CHILD, handle, head }),
            onConnected: (connected) => emit({ event: "connected", child: CHILD, handle, connected }),
            onStateChanged: () => undefined,
          }),
        )
        return { kind: "json", status: 200, body: {} }
      }
      default:
        return { kind: "json", status: 400, body: { error: { code: "invalid_request" } } }
    }
  }

  const keyring = async (data: Readonly<Record<string, unknown>>) => {
    if (data["op"] === "sign") {
      const purpose = data["purpose"]
      const payload = Buffer.from(
        String(purpose === "object-digest" ? data["digest"] : data["canonicalJson"]),
        "base64url",
      )
      const request = (
        purpose === "object-digest" ? { purpose, digest: payload } : { purpose, canonicalJson: payload }
      ) as DeviceKeyringSignRequest
      return { op: "sign", signature: Buffer.from(await options.keyring.sign(request)).toString("base64url") }
    }
    const plaintext = await options.keyring.unseal(
      Buffer.from(String(data["wrap"]), "base64url"),
      data["binding"] as WrapBinding,
    )
    return { op: "unseal", plaintext: Buffer.from(plaintext).toString("base64url") }
  }

  const stop = (handle: string) => {
    streams.get(handle)?.()
    streams.delete(handle)
  }
  return {
    signal: lifetime.signal,
    close() {
      lifetime.abort()
      for (const handle of [...streams.keys()]) stop(handle)
    },
    onEvent(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    async request(request) {
      switch (request.op) {
        case "descriptor":
          return descriptor
        case "operationBegin":
          handles += 1
          return { handle: `op-${handles}` }
        case "operationCancel":
        case "operationEnd":
          stop(request.handle)
          return {}
        case "service":
          return service(request.handle, request.data as Readonly<Record<string, unknown>>)
        case "keyring":
          return keyring(request.data as Readonly<Record<string, unknown>>)
        default:
          throw new DesktopSyncRefused()
      }
    },
  }
}
