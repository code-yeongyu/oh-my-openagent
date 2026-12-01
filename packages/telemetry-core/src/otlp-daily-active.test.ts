import { expect, test } from "bun:test"
import { projectDailyActive } from "./otlp-daily-active"

const ping = {
  day_utc: "2026-12-01",
  reason: "plugin_loaded",
  source: "plugin",
  package_name: "oh-my-openagent",
  plugin_name: "oh-my-openagent",
  runtime: "bun",
  runtime_version: "1.4.5",
  $is_server: true,
  shell: "/home/someone/.nix-profile/bin/zsh",
  terminal: "MyCustomTerm",
  timezone: "Asia/Seoul",
  locale: "ko-KR",
  cpu_model: "Apple M4 Pro",
  cpu_count: 14,
  total_memory_gb: 64,
  $set: { name: "someone" },
}

test("only the kept fields go on the wire; cpu, memory, raw time zone, locale and person properties never do", () => {
  const wire = projectDailyActive(ping, new Date("2026-12-01T00:00:00Z"))
  expect(Object.keys(wire).toSorted()).toEqual(
    [
      "omo.day_utc",
      "omo.is_server",
      "omo.language",
      "omo.package_name",
      "omo.plugin_name",
      "omo.runtime",
      "omo.runtime_version",
      "omo.shell",
      "omo.source",
      "omo.terminal",
      "omo.trigger",
      "omo.utc_offset_minutes",
    ].toSorted(),
  )
  expect(wire["omo.trigger"]).toBe("plugin_loaded")
  expect(wire["omo.language"]).toBe("ko")
  expect(wire["omo.shell"]).toBe("zsh")
  expect(wire["omo.terminal"]).toBe("other")
  expect(JSON.stringify(wire)).not.toMatch(/someone|Apple|Seoul|ko-KR|nix-profile/u)
})

test.each([
  ["C:\\Program Files\\Git\\usr\\bin\\bash.exe", "bash"],
  ["C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", "powershell"],
  ["/opt/custom/myshell", "other"],
])("the shell path %s travels as %s", (shell, expected) => {
  expect(projectDailyActive({ shell })["omo.shell"]).toBe(expected)
})

test.each([
  ["en_US.UTF-8", "en"],
  ["xx-YY", "other"],
])("the locale %s travels as language %s", (locale, expected) => {
  expect(projectDailyActive({ locale })["omo.language"]).toBe(expected)
})

test("a locale with no language part sends no language", () => {
  expect(projectDailyActive({ locale: "C" })).not.toHaveProperty("omo.language")
})

test("the time zone travels as whole minutes east of UTC within the collector's range", () => {
  const offset = projectDailyActive({}, new Date("2026-12-01T00:00:00Z"))["omo.utc_offset_minutes"]
  expect(Number.isInteger(offset)).toBe(true)
  expect(offset).toBeGreaterThanOrEqual(-720)
  expect(offset).toBeLessThanOrEqual(840)
})

test("a runtime version keeps only MAJOR.MINOR.PATCH", () => {
  expect(projectDailyActive({ runtime_version: "v24.11.1" })["omo.runtime_version"]).toBe("24.11.1")
  expect(projectDailyActive({ runtime_version: "1.4.5-canary.20261201+abc" })).not.toHaveProperty("omo.runtime_version")
})
