import { readFileSync } from "node:fs"

declare const OMO_SENPI_PACKAGE_VERSION: string

/** The omo-senpi package version: the build stamps it; a source run reads package.json. */
export const OMO_NATIVE_PACKAGE_VERSION =
  typeof OMO_SENPI_PACKAGE_VERSION === "string" ? OMO_SENPI_PACKAGE_VERSION : readPackageVersion()

function readPackageVersion(): string {
  try {
    const parsed: unknown = JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8"))
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      const version = Reflect.get(parsed, "version")
      if (typeof version === "string") return version
    }
  } catch {
    return "0.0.0"
  }
  return "0.0.0"
}
