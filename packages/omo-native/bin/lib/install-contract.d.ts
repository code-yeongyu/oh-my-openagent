// The omo SDK contract types the install core's JSDoc names, in one declaration so the plain-JS core carries no
// import of the SDK sources (omo-sdk-reachability.audit.test.ts scans .js, never .d.ts).
export type { OmoFailure, OmoValue } from "../../../omo-senpi/src/components/omo-sdk/contract/failure.ts"
export type {
  InstallFailedDetails,
  InstallUpdate,
  InstallVersion,
  SetupApplied,
  SetupInventory,
  SetupPlan,
  SetupStageId,
  SetupSummary,
} from "../../../omo-senpi/src/components/omo-sdk/contract/results/host.ts"
export type { OmoCode } from "../../../omo-senpi/src/components/omo-sdk/contract/codes.ts"
export type { RootCallInput } from "../../../omo-senpi/src/components/omo-sdk/contract/root.ts"
export type { CoreContext, NamespaceCore } from "../../../omo-senpi/src/components/omo-sdk/root/members.ts"
