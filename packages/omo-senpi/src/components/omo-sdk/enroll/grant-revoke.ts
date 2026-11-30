import { type GrantDeviceRevokeAnswer, revokeGrantDevice } from "@oh-my-opencode/omo-opencode/service-auth"
import type { AccountAccess } from "../access"
import type { OmoResult } from "../result"
import type { GrantSpent } from "./outcome"

// The scoped revoke of agent-skills#309: signs out a device an enroll under a person's enrollment grant recorded
// (devices.enroll's device.grant), as the device and agent session that spent the grant, which the service checks. It is
// in the enroll row and is no root call: whether an agent session may call it awaits the r3 LEAD's own ruling, so a
// person's devices.revoke stays the only revoke the root serves.

export const revokeUnderGrant =
  (access: AccountAccess) =>
  (device: { readonly id: string; readonly grant: GrantSpent }): Promise<OmoResult<GrantDeviceRevokeAnswer>> =>
    access.signedIn(({ session, refusalOf }) =>
      revokeGrantDevice(
        session,
        { grant: device.grant.id, deviceId: device.id, session: device.grant.session },
        refusalOf,
      ),
    )
