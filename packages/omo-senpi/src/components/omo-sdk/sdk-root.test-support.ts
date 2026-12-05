import { assembleOmoSdk, type OmoSdkAssembly } from "./assembly"
import type { OmoSdk, OmoSdkOptions } from "./options"

/** A root over fake ports and a chosen principal, which no public entry takes from a caller: tests build roots here. */
export function testOmoSdk(options: OmoSdkOptions = {}, assembly: OmoSdkAssembly = {}): OmoSdk {
  return assembleOmoSdk(options, assembly)
}
