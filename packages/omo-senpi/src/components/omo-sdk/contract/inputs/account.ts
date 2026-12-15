import { Type } from "typebox"

import type { AccountShowResult } from "../../../remote/types"
import type { EnrollTarget } from "../../enroll"
import { callback, Nothing } from "../callback"
import type { UserCode } from "../results/custody"
import { UserCodeShape } from "./custody"

// The account, devices, device service and sync calls of first-party design 6.3 to 6.6 that carry no credential. The
// account service origin is a root option the security design holds (contract/gated.ts), never an input here.
const Id = Type.String({ minLength: 1 })
const None = Type.Object({})

export const AccountWhoami = None
export const AccountDevices = None
export const AccountShow = Type.Object({ account: Type.Optional(Id) })
export const AccountSignInCheck = None
export const AccountSignOut = None
export const AccountForget = Type.Object({
  device: Type.Optional(
    Type.String({ minLength: 1, description: "This device's id; another device is devices.revoke." }),
  ),
})
export const AccountStoreStatus = None
export const AccountStoreEnable = None
export const AccountStoreDisable = Type.Object({ discard: Type.Optional(Type.Boolean()) })

export const DevicesList = None
/**
 * The name's bound is the one `omo account sign-in` applies to a device name (#14523, slice A1c): trimmed first, then 1 to
 * 128 characters, so surrounding whitespace never counts (the pattern bounds the text from its first to its last
 * non-whitespace character); the member sends it trimmed, as the sign-in does.
 */
export const DevicesRename = Type.Object({
  id: Id,
  name: Type.String({ pattern: "^\\s*(?:\\S|\\S[\\s\\S]{0,126}\\S)\\s*$" }),
})
/** The target is a live object (a unibox box, a Doriterm machine, `sshTarget(...)`): any value, kept by identity. */
export const DevicesEnroll = Type.Object({
  target: Type.Unsafe<EnrollTarget>({
    description: "The machine to enroll: an object with the box dialect core's name, exec and spawn.",
  }),
  deviceName: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  replace: Type.Optional(Type.Boolean()),
  /** `code` (the default) needs onUserCode; `invite` (#14368) signs the target in with a device invite and takes none. */
  via: Type.Optional(Type.Union([Type.Literal("code"), Type.Literal("invite")])),
  /** A person's enrollment grant id (agent-skills#309), via invite only: the invite is spent inside the grant's bounds. */
  grant: Type.Optional(Type.String({ pattern: "^[A-Za-z0-9_-]{1,64}$" })),
  /** The spending agent session's id, signed into the spend; absent, this process's PI_SESSION_ID. */
  session: Type.Optional(Type.String({ pattern: "^[A-Za-z0-9_-]{8,128}$" })),
  /** The box provider the grant names, e.g. `instabox`. */
  provider: Type.Optional(Type.String({ pattern: "^[a-z][a-z0-9-]{0,31}$" })),
  onUserCode: Type.Optional(
    callback<(code: UserCode) => void | Promise<void>>({ args: [UserCodeShape], answer: Nothing }),
  ),
})
export const DevicesResolve = Type.Object({ device: Id })
export const DevicesRevoke = Type.Object({
  device: Type.String({ minLength: 1, description: "A device id, name or unique id prefix; never this device." }),
  confirm_name: Type.String({ minLength: 1, description: "The device's name, as the confirmation." }),
})

export const DeviceServiceStatus = None
export const DeviceServiceEndpoints = None
export const DeviceServiceUnregisterEndpoint = Type.Object({
  agentDir: Id,
  force: Type.Optional(Type.Boolean()),
})
export const DeviceServiceInfo = None
export const DeviceServiceEnable = None
export const DeviceServiceDisable = None
export const DeviceServiceControl = None
export const DeviceServiceSetControl = Type.Object({ on: Type.Boolean() })
export const DeviceServiceWake = None
export const DeviceServiceSetWake = Type.Object({
  on: Type.Union([Type.Boolean(), Type.Null()], { description: "null removes the stored value; the default applies." }),
})
// #16192: application topics on the device service's inbox. The topic follows the service's own name rule.
const Topic = Type.String({
  minLength: 1,
  maxLength: 64,
  pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$",
  description: "1-64 letters, digits, '.', '_' or '-', starting with a letter or digit.",
})
export const DeviceServiceTopicsSend = Type.Object({
  device: Type.String({
    minLength: 1,
    description: "The target device: its id, here, its name or a unique id prefix.",
  }),
  topic: Topic,
  body: Type.Unknown({ description: "Any JSON value; the target's service stores it as sent." }),
})
export const DeviceServiceTopicsSubscribe = Type.Object({
  topic: Topic,
  afterSeq: Type.Optional(Type.Integer({ minimum: 0, description: "Deliver only messages after this seq (resume)." })),
})
export const DeviceServiceBootstrap = Type.Object({
  account: Type.Optional(Type.Unsafe<AccountShowResult>({ type: "object" })),
  install: Type.Optional(Type.Boolean()),
  adopt: Type.Optional(Type.Boolean()),
})

export const SyncStatus = None
export const SyncDisable = None
export const SyncApprove = Type.Object({ id: Type.Optional(Id) })
export const SyncConfirmApproval = Type.Object({
  token: Type.String({ minLength: 1, description: "The token sync.approve answered with the code." }),
  accept: Type.Boolean({ description: "Whether the person saw the same code on both screens." }),
})
export const SyncRetirePin = Type.Object({ account: Id })
const OwnershipRepo = Type.Optional(
  Type.String({ minLength: 1, description: "The memory repository; needed only when more than one waits." }),
)
export const SyncOwnershipList = Type.Object({ repo: OwnershipRepo })
export const SyncOwnershipSetAside = Type.Object({ repo: OwnershipRepo })
export const SyncOwnershipUse = Type.Object({
  repo: OwnershipRepo,
  files: Type.Integer({ minimum: 0, description: "The file count sync.ownership.list showed the person." }),
})
