import { test } from "bun:test"
import { buildDeviceServiceDiagnostics } from "./build-device-service-diagnostics"

test("the doctor device service diagnostics bundle matches device-service-core", async () => {
  await buildDeviceServiceDiagnostics(true)
})
