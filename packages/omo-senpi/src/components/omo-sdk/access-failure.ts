import {
  ApiRefusal,
  CredentialStoreError,
  KeychainDeleteRefusedError,
  KeychainLockedError,
  RecoveryExhausted,
  RecoveryPending,
  RequestFailure,
  SecretServiceUnavailableError,
  SessionEnded,
  SignInError,
} from "@oh-my-opencode/account-core"
import { type OmoResult, refused } from "./result"

// The account calls' failure answers, alone so a module that maps a failure (the account view, which enroll's runtime file
// also carries) never imports access.ts and, through it, the CLI session and memory-core (design amendment 36).

export const SIGN_IN = "sign this device in to OmO, then retry"

// A 404 names the resource the refused request was for (#14523); `details.resource` is absent when the request named
// neither the account nor a device.
function notFound<T>(resource: ApiRefusal["resource"]): OmoResult<T> {
  switch (resource) {
    case "account":
      return refused("not_found", "the account service has no such account", SIGN_IN, { resource })
    case "device":
      return refused("not_found", "the account has no such device", "list the devices, then use one of their ids", {
        resource,
      })
    case undefined:
      return refused("not_found", "the account service has no such resource", "check the request, then retry")
  }
}

// Every message here is the SDK's own text: a service or store message can carry a credential, so none is passed on.
export function failure<T>(error: unknown): OmoResult<T> {
  if (error instanceof KeychainLockedError)
    return refused("credential_store_locked", "the credential store is locked", "unlock the keychain, then retry")
  // The native keychain itself unavailable is its own outcome (omo account exits 8, not 9), so it keeps its reason.
  if (error instanceof SecretServiceUnavailableError)
    return refused(
      "credential_store_unavailable",
      "the system keychain is unavailable",
      "make the system keychain available to this process, then retry",
      { reason: "keychain_unavailable" },
    )
  // A delete the unlocked store refused is its own outcome too (omo account exits 11): unlocking cannot help, removing
  // the item by hand can.
  if (error instanceof KeychainDeleteRefusedError)
    return refused(
      "credential_store_unavailable",
      "the system keychain refused to remove the sign-in",
      "remove the OmO sign-in item with the system credential manager, then retry",
      { reason: "delete_refused" },
    )
  if (error instanceof CredentialStoreError)
    return refused(
      "credential_store_unavailable",
      "the credential store could not be read",
      "make the system keychain available to this process, then retry",
    )
  if (error instanceof SessionEnded || error instanceof RecoveryExhausted)
    return refused("session_ended", "the account ended this device's sign-in", SIGN_IN, { code: error.code })
  if (error instanceof RecoveryPending)
    return refused("service_unreachable", "a sign-in refresh is still being confirmed", "retry in a minute", {
      deadline: new Date(error.deadline).toISOString(),
    })
  if (error instanceof ApiRefusal && error.status === 404 && error.code === "not_found") return notFound(error.resource)
  if (error instanceof ApiRefusal)
    return error.status === 401
      ? refused("session_ended", "the account refused this device's sign-in", SIGN_IN, { code: error.code })
      : refused("service_refused", "the account service refused the request", "check the details, then retry", {
          status: error.status,
          code: error.code,
        })
  if (error instanceof RequestFailure)
    return refused(
      "service_unreachable",
      "the account service could not be reached",
      "check the connection, then retry",
    )
  if (error instanceof SignInError || (error instanceof Error && error.name === "ZodError"))
    return refused(
      "service_refused",
      "the account service sent an answer this SDK cannot read",
      "update omo, then retry",
      {
        code: "invalid_response",
      },
    )
  return refused("internal_error", "the omo SDK failed unexpectedly", "retry; report it if it repeats", {
    name: error instanceof Error ? error.name : typeof error,
  })
}
