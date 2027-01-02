import { describe, expect, it } from "bun:test"
import { OhMyOpenCodeConfigSchema } from "./oh-my-opencode-config"

describe("OhMyOpenCodeConfigSchema team_mode", () => {
  it("accepts team_mode when provided", () => {
    // given
    const rawConfig = {
      team_mode: {
        enabled: true,
        max_parallel_members: 2,
      },
    }

    // when
    const result = OhMyOpenCodeConfigSchema.safeParse(rawConfig)

    // then
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.team_mode).toMatchObject({
        enabled: true,
        max_parallel_members: 2,
      })
    }
  })

  it("allows team_mode omission", () => {
    // given
    const rawConfig = {}

    // when
    const result = OhMyOpenCodeConfigSchema.safeParse(rawConfig)

    // then
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.team_mode).toBeUndefined()
    }
  })
})

describe("OhMyOpenCodeConfigSchema telemetry", () => {
  it("allows telemetry omission", () => {
    // given
    const rawConfig = {}

    // when
    const result = OhMyOpenCodeConfigSchema.safeParse(rawConfig)

    // then
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.telemetry).toBeUndefined()
    }
  })

  it("accepts boolean telemetry settings", () => {
    // given
    const enabledConfig = { telemetry: true }
    const disabledConfig = { telemetry: false }

    // when
    const enabledResult = OhMyOpenCodeConfigSchema.safeParse(enabledConfig)
    const disabledResult = OhMyOpenCodeConfigSchema.safeParse(disabledConfig)

    // then
    expect(enabledResult.success).toBe(true)
    expect(disabledResult.success).toBe(true)
    if (enabledResult.success) {
      expect(enabledResult.data.telemetry).toBe(true)
    }
    if (disabledResult.success) {
      expect(disabledResult.data.telemetry).toBe(false)
    }
  })

  it("rejects string telemetry settings", () => {
    // given
    const rawConfig = { telemetry: "yes" }

    // when
    const result = OhMyOpenCodeConfigSchema.safeParse(rawConfig)

    // then
    expect(result.success).toBe(false)
  })
})

describe("OhMyOpenCodeConfigSchema tui", () => {
  it("defaults the TUI sidebar to enabled", () => {
    // given
    const rawConfig = {}

    // when
    const result = OhMyOpenCodeConfigSchema.parse(rawConfig)

    // then
    expect(result.tui?.sidebar.enabled).toBe(true)
  })

  it("allows the TUI sidebar to be disabled", () => {
    // given
    const rawConfig = {
      tui: {
        sidebar: {
          enabled: false,
        },
      },
    }

    // when
    const result = OhMyOpenCodeConfigSchema.parse(rawConfig)

    // then
    expect(result.tui?.sidebar.enabled).toBe(false)
  })
})

describe("OhMyOpenCodeConfigSchema agent_order", () => {
  it("accepts string agent ordering when provided", () => {
    // given
    const rawConfig = {
      agent_order: ["hephaestus", "sisyphus", "prometheus", "atlas"],
    }

    // when
    const result = OhMyOpenCodeConfigSchema.safeParse(rawConfig)

    // then
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.agent_order).toEqual(["hephaestus", "sisyphus", "prometheus", "atlas"])
    }
  })

  it("allows agent_order omission", () => {
    // given
    const rawConfig = {}

    // when
    const result = OhMyOpenCodeConfigSchema.safeParse(rawConfig)

    // then
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.agent_order).toBeUndefined()
    }
  })

  it("rejects abusive agent_order string length and item count", () => {
    // given
    const tooLongName = "x".repeat(129)
    const tooManyNames = Array.from({ length: 65 }, (_, index) => `agent-${index}`)

    // when
    const tooLongResult = OhMyOpenCodeConfigSchema.safeParse({
      agent_order: [tooLongName],
    })
    const tooManyResult = OhMyOpenCodeConfigSchema.safeParse({
      agent_order: tooManyNames,
    })

    // then
    expect(tooLongResult.success).toBe(false)
    expect(tooManyResult.success).toBe(false)
  })
})

describe("OhMyOpenCodeConfigSchema notification", () => {
  it("accepts max_tracked_sessions", () => {
    // given
    const rawConfig = { notification: { max_tracked_sessions: 250 } }

    // when
    const result = OhMyOpenCodeConfigSchema.safeParse(rawConfig)

    // then
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.notification?.max_tracked_sessions).toBe(250)
    }
  })

  it("allows max_tracked_sessions omission", () => {
    // given
    const rawConfig = { notification: { force_enable: true } }

    // when
    const result = OhMyOpenCodeConfigSchema.safeParse(rawConfig)

    // then
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.notification?.max_tracked_sessions).toBeUndefined()
    }
  })

  it("rejects a non-positive max_tracked_sessions", () => {
    // given
    const rawConfig = { notification: { max_tracked_sessions: 0 } }

    // when
    const result = OhMyOpenCodeConfigSchema.safeParse(rawConfig)

    // then
    expect(result.success).toBe(false)
  })
})
