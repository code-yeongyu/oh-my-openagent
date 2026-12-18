import { expect, test } from "bun:test"
import { projectDailyActive } from "@oh-my-opencode/telemetry-core/otlp"
import artifact from "./telemetry-schema.json" with { type: "json" }

type Spec = {
  readonly type: string
  readonly values?: readonly string[]
  readonly pattern?: string
  readonly min?: number
  readonly max?: number
}

// Cross-package contract: the collector pins this file and refuses a record with an undeclared key or value, so
// every key the shared projection emits for this edition's ping must be declared here with an accepted value.
test("every attribute of a Codex daily-active record is declared in the artifact the collector pins", () => {
  const declared: Readonly<Record<string, Spec>> = artifact.events["omo.omo_codex_daily_active"]
  for (const reason of ["install_started", "install_completed", "cli_run", "session_start"]) {
    const wire = projectDailyActive({
      day_utc: "2026-12-01",
      reason,
      source: "install",
      package_name: "@oh-my-opencode/omo-codex",
      runtime: "node",
      runtime_version: "1.4.5",
      $is_server: false,
      shell: "/bin/zsh",
      terminal: "ghostty",
    })
    for (const [key, value] of Object.entries(wire)) {
      const spec = declared[key]
      expect(spec, key).toBeDefined()
      if (spec?.values !== undefined) expect(spec.values, key).toContain(value)
      if (spec?.pattern !== undefined) expect(String(value), key).toMatch(new RegExp(spec.pattern, "u"))
      if (spec?.min !== undefined) expect(Number(value), key).toBeGreaterThanOrEqual(spec.min)
      if (spec?.max !== undefined) expect(Number(value), key).toBeLessThanOrEqual(spec.max)
    }
  }
})
