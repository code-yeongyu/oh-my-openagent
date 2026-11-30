// A fallback-path launch in miniature (#12057): the launcher's private-descriptor table is in this process's env and no
// host CLI captured it. Registration selects the account source; the sidecar's claim is the real one.
// Usage: SENPI_PRIVATE_FDS=... SENPI_PRIVATE_FDS_FINAL=1 bun deferred-private-table.fixture.ts

import { claimInheritedDesktopSync } from "../desktop-sync/desktopClaim"
import { launchCarriedPrivateTable } from "../desktop-sync/launchClassification"
import { serveWorkerPort } from "../desktop-sync/workerPort"
import { selectedDeviceAccountSource } from "./account-runtime-loader"

const envNow = () => ({
  table: process.env.SENPI_PRIVATE_FDS ?? null,
  final: process.env.SENPI_PRIVATE_FDS_FINAL ?? null,
})

let releaseSidecar = () => {}
const sidecarLoaded = new Promise<void>((resolve) => {
  releaseSidecar = resolve
})
let selected: string | undefined
const source = selectedDeviceAccountSource({ env: {} }, async () => {
  await sidecarLoaded
  return {
    claimInheritedDesktopSync,
    serveWorkerPort,
    selectedAccountSource: (selection) => async () => {
      const settled = await selection()
      selected = settled.kind === "unavailable" ? `unavailable:${settled.reason}` : settled.kind
      return null
    },
    workerMemorySyncSelection: () => Promise.reject(new Error("no session Worker here")),
  }
})
const afterRegister = envNow()
const declaredBeforeClaim = launchCarriedPrivateTable()
releaseSidecar()
await source()
const captured = Reflect.get(globalThis, Symbol.for("senpi.private-fds.v3")) as
  | { readonly present: boolean; readonly declared: ReadonlySet<string> }
  | undefined
process.stdout.write(
  `${JSON.stringify({
    afterRegister,
    declaredBeforeClaim,
    selected,
    capturedPresent: captured?.present ?? null,
    capturedDeclared: captured === undefined ? [] : [...captured.declared],
    afterClaim: envNow(),
  })}\n`,
)
