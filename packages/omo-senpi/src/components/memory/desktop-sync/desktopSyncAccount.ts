import { z } from "zod"
import type {
  DesktopSyncAccount,
  DesktopSyncDescriptor,
  DesktopSyncOperation,
  GenesisBridge,
  GenesisBridgeResult,
  SyncOperationAuthority,
} from "@oh-my-opencode/memory-core/sync-engine"
import type { DeviceKeyring } from "@oh-my-opencode/memory-core/keyring"
// The light subpath: a value import from sync-engine would pull the whole engine (and its wasm asset) into this bundle.
import { SYNC_CAPABILITIES } from "@oh-my-opencode/memory-core/sync-capabilities"
import { desktopSyncAccountPorts } from "./desktopSyncAccountPorts"
import { desktopSyncBoundary } from "./desktopSyncBoundary"
import { desktopRecoveryBridge, desktopRecoveryGuarded } from "./desktopRecoveryBridge"
import { desktopListKeysGuarded, desktopSyncKeys } from "./desktopSyncKeys"
import { openDesktopSyncOperation } from "./desktopSyncOperation"
import { DesktopSyncServiceError, SyncDescriptor } from "./desktopSyncPortSchema"
import { DesktopSyncRefused, type DesktopSyncEvent, type DesktopSyncWire } from "./desktopSyncProtocol"
import { desktopSyncReplicationPort } from "./desktopSyncReplicationPort"

export type DesktopSyncEngineWire = DesktopSyncWire & {
  readonly signal: AbortSignal
  close(): void
  onEvent(listener: (event: DesktopSyncEvent) => void): () => void
}

const signature = z.strictObject({ op: z.literal("sign"), signature: z.string() })
const unsealed = z.strictObject({ op: z.literal("unseal"), plaintext: z.string() })
const signedAccount = z.object({ account: z.string() })
const capability = z.object({ prfSupported: z.boolean(), genesisSupported: z.boolean() })
// Shape only: memory-core's enable path re-validates the prepared genesis exactly before anything is signed.
const genesisResult = z.union([
  z.object({
    ok: z.literal(true),
    prepared: z.object({
      body: z.object({ kind: z.literal("genesis"), account: z.string() }).passthrough(),
      wraps: z.tuple([z.unknown(), z.unknown()]),
    }),
  }),
  z.object({
    ok: z.literal(false),
    reason: z.enum([
      "cancelled",
      "no-prf",
      "no-user-verification",
      "not-survivable",
      "credential-reused",
      "rp-mismatch",
      "key-mismatch",
      "unavailable",
    ]),
  }),
])
const bytes = (value: string, length?: number) => {
  const decoded = Buffer.from(value, "base64url")
  if (decoded.toString("base64url") !== value || (length !== undefined && decoded.length !== length)) {
    throw new DesktopSyncServiceError("malformed_reply", 200)
  }
  return new Uint8Array(decoded)
}

const sameDescriptor = (a: DesktopSyncDescriptor, b: DesktopSyncDescriptor) =>
  a.generation === b.generation &&
  a.incarnation === b.incarnation &&
  a.accountId === b.accountId &&
  a.serviceOrigin === b.serviceOrigin &&
  a.serviceDeviceId === b.serviceDeviceId &&
  a.syncPrincipalId === b.syncPrincipalId &&
  a.publicKeys.signing === b.publicKeys.signing &&
  a.publicKeys.sealing === b.publicKeys.sealing

/** Install this source in the engine's composition root, never the CLI credential source. */
export async function openDesktopSyncAccount(wire: DesktopSyncEngineWire, home?: string): Promise<DesktopSyncAccount> {
  // The account ends with the channel or at main's `retired` event, which leaves the channel open (#13325). Listening
  // before the descriptor request also ends an account whose describe raced its own retirement.
  const retired = new AbortController()
  const stopListening = wire.onEvent((event) => {
    if (event.event === "retired") retired.abort()
  })
  const signal = AbortSignal.any([wire.signal, retired.signal])
  signal.addEventListener("abort", stopListening, { once: true })
  try {
    return await openAccount(wire, signal, home, () => retired.abort())
  } catch (error) {
    retired.abort()
    throw error
  }
}

async function openAccount(
  wire: DesktopSyncEngineWire,
  signal: AbortSignal,
  home: string | undefined,
  end: () => void,
): Promise<DesktopSyncAccount> {
  const descriptor: DesktopSyncDescriptor = SyncDescriptor.parse(await wire.request({ op: "descriptor" }))
  const boundary = desktopSyncBoundary(descriptor, signal, home)
  const accountAuthority: SyncOperationAuthority = {
    signal,
    admit(effect) {
      if (signal.aborted) throw new DesktopSyncRefused()
      return effect()
    },
    boundary,
  }
  const open = async (authority: SyncOperationAuthority) => {
    const operation = await openDesktopSyncOperation(wire, {
      signal: AbortSignal.any([signal, authority.signal]),
      admit: (effect) => accountAuthority.admit(() => authority.admit(effect)),
    })
    // A1.1-M3: desktop main copies syncCapabilities verbatim into the `omo-sync-capabilities` header of this request.
    const call = (data: Readonly<Record<string, unknown>>) =>
      operation.request({ op: "service", data: { ...data, syncCapabilities: SYNC_CAPABILITIES } })
    const keyring: DeviceKeyring = {
      principal: () => ({ kind: "device", id: descriptor.syncPrincipalId }),
      publicKeys: () => descriptor.publicKeys,
      async sign(request) {
        if (request.purpose !== "object-digest") {
          // Main signs a record only for the captured account; refuse a foreign one before it reaches the channel.
          const parsed = signedAccount.safeParse(JSON.parse(Buffer.from(request.canonicalJson).toString("utf8")))
          if (!parsed.success || parsed.data.account !== descriptor.accountId) throw new DesktopSyncRefused()
        }
        const data =
          request.purpose === "object-digest"
            ? { op: "sign", purpose: request.purpose, digest: Buffer.from(request.digest).toString("base64url") }
            : {
                op: "sign",
                purpose: request.purpose,
                canonicalJson: Buffer.from(request.canonicalJson).toString("base64url"),
              }
        return bytes(signature.parse(await operation.request({ op: "keyring", data })).signature, 64)
      },
      async unseal(wrap, binding) {
        if (binding.account !== descriptor.accountId) throw new DesktopSyncRefused()
        const reply = unsealed.parse(
          await operation.request({
            op: "keyring",
            data: { op: "unseal", wrap: Buffer.from(wrap).toString("base64url"), binding },
          }),
        )
        return bytes(reply.plaintext)
      },
    }
    return {
      ...desktopSyncAccountPorts(call, descriptor),
      handle: operation.handle,
      call,
      request: operation.request,
      close: operation.close,
      keyring,
    }
  }
  const background = await open(accountAuthority)
  const transport = desktopSyncReplicationPort(background.call, (handlers) => {
    let active = true
    let subscription: Awaited<ReturnType<typeof open>> | undefined
    const remove = wire.onEvent((event) => {
      if (!active || signal.aborted || event.event === "retired" || event.handle !== subscription?.handle) return
      if (event.event === "advanced") handlers.onAdvanced(event.head)
      else handlers.onConnected(event.connected)
    })
    void open(accountAuthority)
      .then(async (operation) => {
        subscription = operation
        if (!active) return operation.close()
        await operation.call({ op: "subscribe" })
      })
      .catch(() => {
        if (active && !signal.aborted) handlers.onConnected(false)
      })
    return () => {
      if (!active) return
      active = false
      remove()
      if (subscription !== undefined && !signal.aborted) void subscription.close().catch(() => undefined)
    }
  })
  const forOperation = async (authority: SyncOperationAuthority): Promise<DesktopSyncOperation> => {
    const operation = await open(authority)
    const ports = {
      keyring: operation.keyring,
      chain: operation.chain,
      pairing: operation.pairing,
      devices: operation.devices,
      close: operation.close,
      ...(desktopListKeysGuarded(descriptor) && {
        keys: desktopSyncKeys(operation, operation.call, operation.keyring, descriptor),
      }),
    }
    const phrase = descriptor.phraseGenesis === "supported"
    const recover = desktopRecoveryGuarded(descriptor)
    if (descriptor.genesis !== "supported" && !phrase && !recover) return ports
    try {
      const offered =
        descriptor.genesis === "supported"
          ? capability.parse(await authority.admit(() => wire.request({ op: "capability" })))
          : { prfSupported: false, genesisSupported: false }
      // Bound to this operation's main-issued handle; never the background account ports.
      const genesis: GenesisBridge = {
        prfSupported: offered.prfSupported && offered.genesisSupported,
        async createGenesis(request, options) {
          const reply = await options.operation.admit(() => operation.request({ op: "genesisRun", data: request }))
          return genesisResult.parse(reply) as GenesisBridgeResult
        },
        ...(phrase && {
          phraseSupported: true,
          // The words stay in desktop main's protected window; only the public prepared genesis comes back.
          async createPhraseGenesis(request, options) {
            const reply = await options.operation.admit(() =>
              operation.request({ op: "phraseGenesisRun", data: request }),
            )
            return genesisResult.parse(reply) as GenesisBridgeResult
          },
        }),
      }
      // Recovery runs in main over this operation's handle too (D12); the PRF flag gates only the passkey method.
      const recovery = recover
        ? {
            recovery: (report: (code: "bridge_result_invalid") => void) =>
              desktopRecoveryBridge(operation, offered.prfSupported, report),
          }
        : {}
      return { ...ports, ...(descriptor.genesis === "supported" || phrase ? { genesis } : {}), ...recovery }
    } catch (error) {
      await operation.close()
      throw error
    }
  }
  return {
    kind: "desktop",
    descriptor,
    signal,
    keyring: background.keyring,
    chain: background.chain,
    pairing: background.pairing,
    devices: background.devices,
    revocationView: background.revocationView,
    transport,
    boundary,
    forOperation,
    async isCurrent() {
      if (signal.aborted) return false
      const current = SyncDescriptor.parse(await wire.request({ op: "descriptor" }))
      const live =
        !signal.aborted &&
        sameDescriptor(current, descriptor) &&
        (await boundary(() => true).then(
          () => true,
          () => false,
        ))
      // Callers replace an account that is not current (the account source opens main's next one), so it ends here:
      // its `retired` listener leaves the channel and sessions on it end, with or without a `retired` event.
      if (!live) end()
      return live
    },
  }
}
