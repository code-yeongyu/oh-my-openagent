// Vendored from sisyphuslabs/omo-relay-daemon@137cf5563d8c14c9dcb4c0133c08b5953cac492f packages/local-api/src/protocol-status.ts
import type { DeviceRef, Policy } from "./protocol.ts";
import type { StatusUpdate } from "./protocol-control.ts";
import type { StatusState } from "./vocabulary.ts";

// #1031 (0.1.31): why the service asks for sign-in, beside the unchanged code sign_in_required: no adopted device, the
// device revoked, or the account service asking to sign in again. It is sent only to a request that asks
// (`sign_in_reason: true`), because shipped validators refuse an unknown key in status.detail and in an error body.
export const SIGN_IN_REASONS = ["not_adopted", "device_revoked", "reauth_required"] as const;
export type SignInReason = (typeof SIGN_IN_REASONS)[number];
export type StatusDetail = {
  readonly code: string;
  readonly action: string | null;
  readonly sign_in_reason?: SignInReason;
};

export type Status = {
  readonly state: StatusState;
  readonly since_ms: number;
  readonly detail?: StatusDetail;
  readonly device: DeviceRef | null;
  readonly origin_configured: boolean;
  readonly enabled: boolean;
  readonly policy?: Policy;
  readonly update?: StatusUpdate;
  /** 0.1.30: the service's executable path, only in a status.get answer to a request that asked (`exe: true`). */
  readonly exe?: string;
  /** 0.1.57 (omo#15844): each engine endpoint's health, only in a status.get answer to a request that asked (`engines: true`). */
  readonly engines?: readonly EngineHealthRow[];
};

/**
 * 0.1.57 (omo#15844): one engine endpoint by its endpoint key. `observed`: a live observer holds it and this device lists
 * every session it serves; `degraded`: it serves sessions this device does not list (`listed` < `rows`), or no live
 * observer holds it and `failure` names the last failed dial (an engine error code, an errno or the error class).
 */
export type EngineHealthRow = {
  readonly endpoint: string;
  readonly state: "observed" | "degraded";
  readonly rows: number;
  readonly listed: number;
  readonly failure?: { readonly code: string; readonly at_ms: number };
};

// 0.1.30: exe: true asks for exe in the answer; send it only to a 0.1.30+ service (older ones refuse the field).
// 0.1.31: sign_in_reason: true asks for detail.sign_in_reason (#1031); likewise only to a 0.1.31+ service.
export type StatusGet = {
  readonly id: string;
  readonly type: "status.get";
  readonly exe?: true;
  readonly sign_in_reason?: true;
  readonly engines?: true;
};
