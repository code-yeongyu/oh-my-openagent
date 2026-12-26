import { describe, expect, it } from "bun:test"
import type { OhMyOpenCodeConfig } from "../../config"
import type { BackgroundManager } from "../../features/background-agent"
import type { ModelCacheState } from "../../plugin-state"
import type { PluginContext } from "../types"
import { createSessionHooks, resolveSessionNotificationConfig } from "./create-session-hooks"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"

const mockContext = unsafeTestValue<PluginContext>({
  directory: "/tmp",
  client: {
    tui: {
      showToast: async () => ({}),
    },
    session: {
      get: async () => ({ data: null }),
      update: async () => ({}),
    },
  },
})

const mockModelCacheState = {} as ModelCacheState
const mockBackgroundManager = unsafeTestValue<BackgroundManager>({})

describe("createSessionHooks", () => {
  it("keeps model fallback disabled when config is unset", () => {
    // given
    const pluginConfig = {} as OhMyOpenCodeConfig

    // when
    const result = createSessionHooks({
      ctx: mockContext,
      pluginConfig,
      modelCacheState: mockModelCacheState,
      backgroundManager: mockBackgroundManager,
      isHookEnabled: (hookName) => hookName === "model-fallback",
      safeHookEnabled: true,
    })

    // then
    expect(result.modelFallback).toBeNull()
  })

  it("creates model fallback hook when config explicitly enables it", () => {
    // given
    const pluginConfig = { model_fallback: true } as OhMyOpenCodeConfig

    // when
    const result = createSessionHooks({
      ctx: mockContext,
      pluginConfig,
      modelCacheState: mockModelCacheState,
      backgroundManager: mockBackgroundManager,
      isHookEnabled: (hookName) => hookName === "model-fallback",
      safeHookEnabled: true,
    })

    // then
    expect(result.modelFallback).not.toBeNull()
  })

  it("does not create removed context window monitor hook", () => {
    // given
    const pluginConfig = {} as OhMyOpenCodeConfig

    // when
    const result = createSessionHooks({
      ctx: mockContext,
      pluginConfig,
      modelCacheState: mockModelCacheState,
      backgroundManager: mockBackgroundManager,
      isHookEnabled: (hookName: string) => hookName === "context-window-monitor",
      safeHookEnabled: true,
    })

    // then
    expect("contextWindowMonitor" in result).toBe(false)
  })

  it("skips interactive bash session hook when tmux integration is disabled", () => {
    // given
    const pluginConfig = {
      tmux: {
        enabled: false,
        layout: "main-vertical",
        main_pane_size: 60,
        main_pane_min_width: 120,
        agent_pane_min_width: 40,
        isolation: "inline",
      },
    } as OhMyOpenCodeConfig

    // when
    const result = createSessionHooks({
      ctx: mockContext,
      pluginConfig,
      modelCacheState: mockModelCacheState,
      backgroundManager: mockBackgroundManager,
      isHookEnabled: (hookName) => hookName === "interactive-bash-session",
      safeHookEnabled: true,
    })

    // then
    expect(result.interactiveBashSession).toBeNull()
  })

  it("skips ast-grep sg provision when disabled hooks exclude it", () => {
    // given
    const pluginConfig = unsafeTestValue<OhMyOpenCodeConfig>({})

    // when
    const result = createSessionHooks({
      ctx: mockContext,
      pluginConfig,
      modelCacheState: mockModelCacheState,
      backgroundManager: mockBackgroundManager,
      isHookEnabled: (hookName) => hookName !== "ast-grep-sg-provision",
      safeHookEnabled: true,
    })

    // then
    expect(result.astGrepSgProvision).toBeNull()
  })

  it("keeps ast-grep sg provision registered when the hook is enabled", () => {
    // given
    const pluginConfig = unsafeTestValue<OhMyOpenCodeConfig>({})

    // when
    const result = createSessionHooks({
      ctx: mockContext,
      pluginConfig,
      modelCacheState: mockModelCacheState,
      backgroundManager: mockBackgroundManager,
      isHookEnabled: (hookName) => hookName === "ast-grep-sg-provision",
      safeHookEnabled: true,
    })

    // then
    expect(result.astGrepSgProvision).not.toBeNull()
  })
  it("passes the configured session cap to the notification factory", () => {
    // given
    const received: unknown[] = []

    // when
    const result = createSessionHooks({
      ctx: mockContext,
      pluginConfig: unsafeTestValue<OhMyOpenCodeConfig>({ notification: { max_tracked_sessions: 7 } }),
      modelCacheState: mockModelCacheState,
      backgroundManager: mockBackgroundManager,
      isHookEnabled: (hookName) => hookName === "session-notification",
      safeHookEnabled: true,
      deps: {
        createSessionNotification: (_ctx: unknown, config: unknown) => {
          received.push(config)
          return async () => {}
        },
      },
    })

    // then
    expect(result.sessionNotification).not.toBeNull()
    expect(received).toEqual([{ maxTrackedSessions: 7 }])
  })
})

describe("resolveSessionNotificationConfig", () => {
  it("returns undefined when max_tracked_sessions is not set", () => {
    // given
    const pluginConfig = unsafeTestValue<OhMyOpenCodeConfig>({})

    // when
    const result = resolveSessionNotificationConfig(pluginConfig)

    // then
    expect(result).toBeUndefined()
  })

  it("passes the configured session cap to the notification hook", () => {
    // given
    const pluginConfig = unsafeTestValue<OhMyOpenCodeConfig>({ notification: { max_tracked_sessions: 1 } })

    // when
    const result = resolveSessionNotificationConfig(pluginConfig)

    // then
    expect(result).toEqual({ maxTrackedSessions: 1 })
  })
})
