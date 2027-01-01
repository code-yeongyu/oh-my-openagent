import { describe, expect, test } from "bun:test"

import omoNativeManifest from "../package.json"
import omoSenpiManifest from "../../omo-senpi/package.json"
import omoOpenCodeManifest from "../../omo-opencode/package.json"
import senpiTaskManifest from "../../senpi-task/package.json"
import rootManifest from "../../../package.json"

// The root pin names the version, `pin-bump:senpi` moves it, and every manifest has to agree with it.
const SENPI_PIN = rootManifest.devDependencies["@code-yeongyu/senpi"]
const EXACT_CALVER = /^\d{4}\.\d{1,2}\.\d{1,2}(?:-\d+)?$/

describe("senpi dependency pin", () => {
  describe("#given the manifests that pin @code-yeongyu/senpi", () => {
    describe("#when their pins are read", () => {
      test("#then omo-ai pins the exact senpi version", () => {
        expect(omoNativeManifest.dependencies["@code-yeongyu/senpi"]).toBe(SENPI_PIN)
      })

      test("#then omo-senpi peer and dev pins match", () => {
        expect(omoSenpiManifest.peerDependencies["@code-yeongyu/senpi"]).toBe(SENPI_PIN)
        expect(omoSenpiManifest.devDependencies["@code-yeongyu/senpi"]).toBe(SENPI_PIN)
        expect(omoSenpiManifest.devDependencies["@code-yeongyu/senpi-agent-core"]).toBe(SENPI_PIN)
        expect(omoSenpiManifest.devDependencies["@code-yeongyu/senpi-codemode"]).toBe(SENPI_PIN)
        expect(omoSenpiManifest.devDependencies["@earendil-works/pi-ai"]).toBe(
          `npm:@code-yeongyu/senpi-ai@${SENPI_PIN}`,
        )
        expect(omoSenpiManifest.dependencies["@earendil-works/pi-tui"]).toBe(`npm:@code-yeongyu/senpi-tui@${SENPI_PIN}`)
      })

      test("#then the root pin is one exact version", () => {
        expect(SENPI_PIN).toMatch(EXACT_CALVER)
      })

      test("#then OpenCode uses the same engine and catalog as Native", () => {
        expect(omoOpenCodeManifest.dependencies["@code-yeongyu/senpi"]).toBe(SENPI_PIN)
        expect(omoOpenCodeManifest.dependencies["@earendil-works/pi-ai"]).toBe(
          `npm:@code-yeongyu/senpi-ai@${SENPI_PIN}`,
        )
      })

      test("#then senpi-task pins match", () => {
        const pins = [
          ...Object.entries(senpiTaskManifest.dependencies ?? {}),
          ...Object.entries(senpiTaskManifest.devDependencies ?? {}),
          ...Object.entries(senpiTaskManifest.peerDependencies ?? {}),
        ].filter(([name]) => name === "@code-yeongyu/senpi")
        expect(pins.length).toBeGreaterThan(0)
        for (const [, version] of pins) expect(version).toBe(SENPI_PIN)
        expect(senpiTaskManifest.peerDependencies["@earendil-works/pi-tui"]).toBe(SENPI_PIN)
        expect(senpiTaskManifest.devDependencies["@earendil-works/pi-tui"]).toBe(
          `npm:@code-yeongyu/senpi-tui@${SENPI_PIN}`,
        )
      })
    })
  })
})
