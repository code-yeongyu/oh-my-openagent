import { instantCall, streamCall, valueCall } from "../call-spec"
import * as input from "../inputs/account"
import type * as result from "../results/account"

// The devices, account, deviceService and sync namespaces (first-party design 6.3 to 6.6).
export const ACCOUNT_CALLS = {
  "account.whoami": valueCall<result.WhoAmI>()(input.AccountWhoami),
  "account.devices": valueCall<readonly result.LiveDevice[]>()(input.AccountDevices),
  "account.show": valueCall<result.AccountShown>()(input.AccountShow),
  "account.signInCheck": instantCall<result.SignInCheck>()(input.AccountSignInCheck),
  "account.signOut": valueCall<result.SignedOut>()(input.AccountSignOut),
  "account.forget": valueCall<result.Forgotten>()(input.AccountForget),
  "account.store.status": valueCall<result.StoreStatus>()(input.AccountStoreStatus),
  "account.store.enable": valueCall<result.StoreEnabled>()(input.AccountStoreEnable),
  "account.store.disable": valueCall<result.StoreDisabled>()(input.AccountStoreDisable),
  "devices.list": valueCall<readonly result.ListedDevice[]>()(input.DevicesList),
  "devices.enroll": valueCall<result.Enrolled>()(input.DevicesEnroll),
  "devices.rename": valueCall<result.LiveDevice>()(input.DevicesRename),
  "devices.resolve": valueCall<result.DeviceRow | result.DeviceIdentifiers>()(input.DevicesResolve),
  "devices.revoke": valueCall<result.Revoked>()(input.DevicesRevoke),
  "deviceService.status": valueCall<result.DeviceServiceStatus>()(input.DeviceServiceStatus),
  "deviceService.endpoints": valueCall<readonly string[]>()(input.DeviceServiceEndpoints),
  "deviceService.unregisterEndpoint": valueCall<result.EndpointUnregistered>()(input.DeviceServiceUnregisterEndpoint),
  "deviceService.info": valueCall<result.ServiceInfo>()(input.DeviceServiceInfo),
  "deviceService.enable": valueCall<result.Enabled>()(input.DeviceServiceEnable),
  "deviceService.disable": valueCall<result.Enabled>()(input.DeviceServiceDisable),
  "deviceService.control": valueCall<result.ControlState>()(input.DeviceServiceControl),
  "deviceService.setControl": valueCall<result.ControlState>()(input.DeviceServiceSetControl),
  "deviceService.wake": valueCall<result.WakeState>()(input.DeviceServiceWake),
  "deviceService.setWake": valueCall<result.WakeState>()(input.DeviceServiceSetWake),
  "deviceService.bootstrap": valueCall<result.BootstrapResult>()(input.DeviceServiceBootstrap),
  "deviceService.topics.send": valueCall<result.TopicSent>()(input.DeviceServiceTopicsSend),
  "deviceService.topics.subscribe": streamCall<result.TopicMessage, result.TopicSubscriptionEnded>()(
    input.DeviceServiceTopicsSubscribe,
  ),
  "sync.status": valueCall<result.SyncStatusReport>()(input.SyncStatus),
  "sync.disable": valueCall<result.SyncDisabled>()(input.SyncDisable),
  "sync.approve": valueCall<result.SyncApprovalReady>()(input.SyncApprove),
  "sync.confirmApproval": valueCall<result.SyncApproved>()(input.SyncConfirmApproval),
  "sync.retirePin": valueCall<result.PinRetired>()(input.SyncRetirePin),
  "sync.ownership.list": valueCall<result.OwnershipWaiting>()(input.SyncOwnershipList),
  "sync.ownership.setAside": valueCall<result.OwnershipRecorded>()(input.SyncOwnershipSetAside),
  "sync.ownership.use": valueCall<result.OwnershipRecorded>()(input.SyncOwnershipUse),
} as const
