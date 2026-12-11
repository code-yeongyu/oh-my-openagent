import type { OmoMemorySettings } from "@oh-my-opencode/omo-config-core"

import { FakeExtensionAPI } from "../../../test-support/fake-extension-api"

import type { ComponentContext } from "../../extension/types"
import type { SenpiOmoConfigResult } from "../config-resolution"

export type SessionEntryFixture = {
  readonly type: string
  readonly customType?: string
  readonly data?: unknown
  readonly timestamp?: string
}

export class MemoryFakeExtensionAPI extends FakeExtensionAPI {
  readonly entries: Array<{ customType: string; data: unknown; options?: { readonly startupBookkeeping?: boolean } }> =
    []
  readonly entryRenderers: Array<{ customType: string; renderer: unknown }> = []

  appendEntry(customType: string, data?: unknown, options?: { readonly startupBookkeeping?: boolean }): void {
    this.entries.push(options === undefined ? { customType, data } : { customType, data, options })
  }

  registerEntryRenderer(customType: string, renderer: unknown): void {
    this.entryRenderers.push({ customType, renderer })
  }
}

export function memorySettings(overrides: Partial<OmoMemorySettings> = {}): OmoMemorySettings {
  return {
    enabled: true,
    agent: "auto",
    auto_identity: "path",
    reflection: {
      enabled: true,
      trigger: { step_count: 25, on_compaction: true },
      merge: "auto",
      category: "quick",
      timeout_minutes: 15,
      max_concurrent_runs: 1,
      sandbox: "auto",
    },
    nudge: { enabled: true, every_user_turns: 10 },
    facts: { enabled: true, debounce_settles: 4 },
    dream: {
      enabled: true,
      idle_minutes: 30,
      min_hours_between: 24,
      shutdown_launch: true,
      auto_select_max: 5,
      auto_select_max_chars: 150000,
    },
    people: { enabled: true, max_entries: 40, max_entry_chars: 200 },
    agreements: { enabled: true, needs_human_threshold: 3, max_items: 64 },
    soul: { edit_notice: true },
    write_notice: { enabled: true },
    sync: { enabled: true },
    search: { enabled: true },
    recall: {
      enabled: true,
      max_items: 2,
      category: "quick",
      event_caps: { tool_args: 400, result_head: 600, assistant: 1500, prompt: 4000 },
      sidecar_max_tokens: 48000,
      max_concurrent_wakes: 2,
      tool_budget: 8,
      query_expansion: false,
    },
    project_scope: { nudge: true, recall: true },
    projection: { max_entries_per_directory: 0, max_bytes: 40960 },
    runtime: {
      retention_days: 7,
      abandoned_journal_days: 14,
      completions_days: 30,
      pass_budget_ms: 60000,
      discard_unreflected_journals: false,
      max_bytes: 2 * 1024 * 1024 * 1024,
    },
    compile_warn_tokens: 30000,
    integrate_after_history_replace: true,
    agents: {},
    ...overrides,
  }
}

export function loadedMemoryConfig(memory: OmoMemorySettings): SenpiOmoConfigResult {
  return { config: { memory }, diagnostics: [], layers: [], sources: [] }
}

export function componentContext(
  flags: Readonly<Record<string, boolean | string | undefined>> = {},
): ComponentContext & {
  readonly logs: Array<{ level: string; message: string; details?: unknown }>
} {
  const logs: Array<{ level: string; message: string; details?: unknown }> = []
  return {
    logs,
    config: { getFlag: (name) => flags[name] },
    logger: {
      info: (message, details) => logs.push({ level: "info", message, details }),
      warn: (message, details) => logs.push({ level: "warn", message, details }),
      error: (message, details) => logs.push({ level: "error", message, details }),
    },
  }
}

export function sessionContext(
  options: {
    readonly entries?: readonly SessionEntryFixture[]
    readonly notifications?: Array<{ message: string; level: string }>
    readonly sessionId?: string
    /** The session's own working directory, as senpi's ExtensionContext reports it. */
    readonly cwd?: string
  } = {},
): {
  readonly sessionManager: {
    getEntryCount(): number
    getEntries(): Promise<readonly SessionEntryFixture[]>
    reduceHistory<S>(reducer: {
      readonly initial: () => S
      readonly add: (state: S, entry: SessionEntryFixture) => S
    }): Promise<S>
    getSessionId(): string
  }
  readonly ui: { notify(message: string, level: string): void }
  readonly cwd?: string
} {
  const notifications = options.notifications ?? []
  return {
    sessionManager: {
      getEntryCount: () => (options.entries ?? []).length,
      getEntries: async () => options.entries ?? [],
      reduceHistory: async (reducer) => (options.entries ?? []).reduce(reducer.add, reducer.initial()),
      getSessionId: () => options.sessionId ?? "session-1",
    },
    ui: { notify: (message, level) => notifications.push({ message, level }) },
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
  }
}
