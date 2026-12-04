import { readdirSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { HEALTHY_THREADS, type HealthyRow } from "./thread-scan.test-support"
import type { RootCallKey } from "../contract"

export const PRINCIPALS = [
  undefined,
  { kind: "person", uid: 501 },
  { kind: "session", session_id: "s-1" },
  { kind: "connector", binding: "b-1" },
  { kind: "service" },
] as const
// The pure calls (the registry's closed list): they touch no port.
const ROWS_DIR = join(dirname(fileURLToPath(import.meta.url)), "../../../../../../script/sdk-parity/rows")
export const PURE_CALLS = new Set(
  readdirSync(ROWS_DIR)
    .filter((name) => name.endsWith(".json"))
    .flatMap(
      (name) =>
        (JSON.parse(readFileSync(join(ROWS_DIR, name), "utf8")) as { rows: { sdk?: string; pure?: true }[] }).rows,
    )
    .filter((row) => row.pure === true && row.sdk !== undefined)
    .map((row) => row.sdk as string),
)
// Built, permitted calls that answer without touching a port, with every port faulting (observed; each with its reason).
// Permitted, built calls that still answer without a port: GAPS, each with the slice that gives the call its port. The
// list is closed and self-retiring: once the call touches a port, the exact-list check below fails until its entry is
// removed. daemon.warm opens the daemon's socket directly; config.explain and config.edit refuse the scan's canary key
// (path_not_allowed) and config.revert its canary receipt (receipt_not_found) before they touch a file; each reads and
// writes through ports.fileSystem only for an allowlisted key or a recorded edit.
const PORT_GAPS: readonly {
  readonly call: RootCallKey
  readonly principals: readonly string[]
  readonly owner: string
}[] = [
  // The topic calls reach the device service through a local API connection of their own, not a root port.
  { call: "deviceService.topics.send", principals: ["script", "person"], owner: "#16192" },
  { call: "deviceService.topics.subscribe", principals: ["script", "person"], owner: "#16192" },
  { call: "config.explain", principals: ["script", "person"], owner: "config file-system port" },
  { call: "config.edit", principals: ["script", "person"], owner: "config file-system port" },
  { call: "config.revert", principals: ["script", "person"], owner: "config file-system port" },
  { call: "daemon.warm", principals: ["script", "person"], owner: "C1a" },
]
export const ANSWERED_WITHOUT_A_PORT: Readonly<Record<string, readonly string[]>> = Object.fromEntries(
  ["script", "person", "session", "connector", "service"].map((kind) => [
    kind,
    PORT_GAPS.filter((gap) => gap.principals.includes(kind)).map((gap) => gap.call),
  ]),
)

// The healthy pass, per built call admitted for a principal (design lane ruling, t72y's form): the answer KIND for each of
// the two driver inputs, the call's OWN port family where it has one (reading the credential store first is the account
// precondition, never the call's port), and whether its answer's CONTENT was scanned: `scanned: false` means the healthy
// answer is a typed refusal only because the fixture holds nothing to answer with, or the call has no member yet, so no
// data-carrying answer of it passed the scan. Each such row names the slice that clears it and is self-retiring: a
// `scanned: false` row whose call answers ok is stale and fails. A boundary refusal or an unbuilt call is judged above.
const NOT_SERVED_CONFIG =
  "not served to a session or a service until its output is shown to carry nothing from the files it reads"
export const HEALTHY: Readonly<Record<string, HealthyRow>> = {
  "account.devices": {
    kinds: { script: ["ok"], person: ["ok"], session: ["ok"] },
    port: "ports.session",
    scanned: true,
  },
  "account.adopt": { kinds: { script: ["ok"], person: ["ok"] }, port: "ports.accountAdopt", scanned: true },
  "account.credentials.handOver": {
    kinds: { script: ["ok"], person: ["ok"] },
    port: "ports.credentialStore",
    scanned: true,
  },
  "account.forget": { kinds: { script: ["ok"], person: ["ok"] }, port: "ports.accountSession", scanned: true },
  "account.show": { kinds: { script: ["ok"], person: ["ok"] }, port: "ports.credentialStore", scanned: true },
  // A root input the launcher child cannot run (the browser route) is refused as unsupported (slice A1b).
  "account.signIn": {
    kinds: { script: ["ok", "unsupported"], person: ["ok", "unsupported"], session: ["ok", "unsupported"] },
    port: "ports.signInProcess",
    scanned: true,
  },
  // A pure probe: no port, and its whole answer is scanned. A session is held from it (root/held-allows.ts).
  "account.signInCheck": { kinds: { script: ["ok"], person: ["ok"] }, scanned: true },
  "account.signOut": { kinds: { script: ["ok"], person: ["ok"] }, port: "ports.accountSession", scanned: true },
  "account.store.disable": {
    kinds: { script: ["credential_store_unavailable"], person: ["credential_store_unavailable"] },
    port: "ports.accountStore",
    scanned: false,
    owner: "A1b",
    reason: "the fake store switch refuses, so no switched store passes the scan",
  },
  "account.store.status": { kinds: { script: ["ok"], person: ["ok"] }, port: "ports.accountStore", scanned: true },
  "account.store.enable": {
    kinds: { script: ["credential_store_unavailable"], person: ["credential_store_unavailable"] },
    port: "ports.accountStore",
    scanned: false,
    owner: "A1b",
    reason: "the fake store switch refuses, so no switched store passes the scan",
  },
  "account.whoami": {
    kinds: { script: ["ok"], person: ["ok"], session: ["ok"] },
    port: "ports.session",
    scanned: true,
  },
  "config.check": {
    kinds: { script: ["ok", "path_not_allowed"], person: ["ok", "path_not_allowed"] },
    port: "ports.fileSystem",
    scanned: true,
    notServed: { session: NOT_SERVED_CONFIG, service: NOT_SERVED_CONFIG },
  },
  "config.edit": {
    kinds: { script: ["path_not_allowed"], person: ["path_not_allowed"] },
    scanned: false,
    owner: "config file-system port",
    reason: "the scan's driver inputs name no allowlisted key, so nothing is written",
  },
  "config.revert": {
    kinds: { script: ["receipt_not_found"], person: ["receipt_not_found"] },
    scanned: false,
    owner: "config file-system port",
    reason: "the scan's driver receipt names no edit record, so nothing is restored",
  },
  "config.explain": {
    kinds: { script: ["path_not_allowed"], person: ["path_not_allowed"] },
    scanned: false,
    owner: "config file-system port",
    reason: "the scan's driver inputs name no allowlisted key, so no value is explained",
    notServed: { session: NOT_SERVED_CONFIG, service: NOT_SERVED_CONFIG },
  },
  "config.modelSwaps": {
    kinds: { script: ["session_not_found"], person: ["session_not_found"] },
    scanned: false,
    owner: "config file-system port",
    reason: "the scan's fake ports name no current session, so no session record is read",
    notServed: { session: NOT_SERVED_CONFIG, service: NOT_SERVED_CONFIG },
  },
  "config.status": {
    kinds: {
      script: ["ok"],
      person: ["ok"],
      session: ["sender_not_allowed"],
      service: ["sender_not_allowed"],
    },
    scanned: true,
    notServed: { session: NOT_SERVED_CONFIG, service: NOT_SERVED_CONFIG },
  },
  "daemon.warm": { kinds: { script: ["not_implemented", "ok"], person: ["not_implemented", "ok"] }, scanned: true },
  "deviceService.status": {
    kinds: { script: ["ok"], person: ["ok"], session: ["ok"], connector: ["ok"], service: ["ok"] },
    port: "ports.deviceServiceStatus",
    scanned: true,
  },
  "deviceService.topics.send": {
    kinds: { script: ["not_found"], person: ["not_found"] },
    scanned: false,
    owner: "#16192",
    reason: "the scan's fake roster holds no device with the sample id, so nothing is sent",
  },
  "deviceService.topics.subscribe": {
    kinds: { script: ["timeout"], person: ["timeout"] },
    scanned: false,
    owner: "#16192",
    reason:
      "the scan's inbox holds no message for the sample topic, so the subscription ends at its deadline unanswered",
  },
  "deviceService.endpoints": {
    kinds: { script: ["ok"], person: ["ok"], session: ["ok"], connector: ["ok"], service: ["ok"] },
    port: "deviceService",
    scanned: true,
  },
  "deviceService.unregisterEndpoint": {
    kinds: { script: ["not_found"], person: ["not_found"] },
    port: "deviceService",
    scanned: true,
  },
  "devices.enroll": {
    // The input with only the required fields takes the code route with no onUserCode: the root refuses it (#14368).
    kinds: { script: ["invalid_arguments", "ok"], person: ["invalid_arguments", "ok"] },
    port: "ports.enroll",
    scanned: true,
  },
  "devices.list": { kinds: { script: ["ok"], person: ["ok"], session: ["ok"] }, port: "deviceService", scanned: true },
  "devices.rename": {
    kinds: { script: ["ok"], person: ["ok"], session: ["ok"] },
    port: "ports.session",
    scanned: true,
  },
  "devices.resolve": {
    kinds: { script: ["not_found"], person: ["not_found"], session: ["not_found"] },
    scanned: false,
    owner: "T1a",
    reason: "the scan's fake roster holds no device with the sample id",
  },
  "devices.revoke": {
    kinds: { script: ["not_found"], person: ["not_found"] },
    port: "ports.session",
    scanned: false,
    owner: "A1c",
    reason: "the scan's fake account lists no device the sample reference names, so nothing is revoked",
  },
  ...HEALTHY_THREADS,
}
