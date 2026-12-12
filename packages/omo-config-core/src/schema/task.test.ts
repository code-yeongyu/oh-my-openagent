import { describe, expect, test } from "bun:test"
import { z } from "zod"

import { OmoTaskSettingsLayerSchema, OmoTaskSettingsSchema, resolveOmoTaskSettings, type OmoTaskSettings } from "./task"
import { OmoConfigSchema } from "./config"

// The JSON Schema the omo schema generator (script/build-omo-schema-document.ts) derives from OmoConfigSchema, with its
// options. Not the committed assets/omo.schema.json: that file describes the last release (#13256).
const generatedOmoJsonSchema = () => z.toJSONSchema(OmoConfigSchema, { target: "draft-7", unrepresentable: "any" })

// 0 is the unbounded sentinel for the concurrency/residency caps: the engine already maps it to
// Infinity (TaskConcurrency.getLimit) and to "admit every child" (residency admission), so the
// schema must let it through unchanged rather than clamping or rejecting it.
describe("OmoTaskSettingsSchema zero-as-unlimited concurrency", () => {
  test("#given global concurrency values #when task settings parse #then zero, one, and eight are accepted", () => {
    expect(OmoTaskSettingsSchema.parse({ global_concurrency: 0 }).global_concurrency).toBe(0)
    expect(OmoTaskSettingsSchema.parse({ global_concurrency: 1 }).global_concurrency).toBe(1)
    expect(OmoTaskSettingsSchema.parse({ global_concurrency: 8 }).global_concurrency).toBe(8)
  })

  test("#given invalid global concurrency values #when task settings parse #then they are rejected", () => {
    for (const value of [-1, 1.5, "x"]) {
      expect(OmoTaskSettingsSchema.safeParse({ global_concurrency: value }).success).toBe(false)
    }
  })

  test("#given no global concurrency layer override #when layer parses #then no default is injected", () => {
    expect(OmoTaskSettingsLayerSchema.parse({})).not.toHaveProperty("global_concurrency")
  })

  test("#given generated schema #when global concurrency values validate #then zero and four pass and negative one fails", async () => {
    const schemaText = JSON.stringify(generatedOmoJsonSchema(), null, 2)
    expect(schemaText).toContain('"global_concurrency"')
    expect(schemaText).toContain('"minimum": 0')
    expect(OmoTaskSettingsSchema.safeParse({ global_concurrency: 4 }).success).toBe(true)
    expect(OmoTaskSettingsSchema.safeParse({ global_concurrency: -1 }).success).toBe(false)
  })

  test("#given zero concurrency caps #when task settings parse #then zero is preserved as the unbounded sentinel", () => {
    // given
    const input = {
      default_concurrency: 0,
      provider_concurrency: { anthropic: 0 },
      model_concurrency: { "anthropic/opus": 0 },
      residency_max_children: 0,
    }

    // when
    const parsed: OmoTaskSettings = OmoTaskSettingsSchema.parse(input)

    // then
    expect(parsed.default_concurrency).toBe(0)
    expect(parsed.provider_concurrency?.anthropic).toBe(0)
    expect(parsed.model_concurrency?.["anthropic/opus"]).toBe(0)
    expect(parsed.residency_max_children).toBe(0)
  })

  test("#given zero concurrency caps #when the layer schema parses #then zero survives layer merging", () => {
    // given
    const input = {
      default_concurrency: 0,
      provider_concurrency: { anthropic: 0 },
      model_concurrency: { "anthropic/opus": 0 },
      residency_max_children: 0,
    }

    // when
    const parsed = OmoTaskSettingsLayerSchema.parse(input)

    // then
    expect(parsed.default_concurrency).toBe(0)
    expect(parsed.provider_concurrency?.anthropic).toBe(0)
    expect(parsed.model_concurrency?.["anthropic/opus"]).toBe(0)
    expect(parsed.residency_max_children).toBe(0)
  })

  test("#given any parallelism #when settings resolve without a residency override #then residency is unlimited", () => {
    expect(resolveOmoTaskSettings({}, () => 14).residency_max_children).toBe("unlimited")
    expect(resolveOmoTaskSettings({}, () => 2).residency_max_children).toBe("unlimited")
  })

  test("#given an explicit zero residency cap #when settings resolve #then the parallelism default never overrides it", () => {
    // given
    const input = { residency_max_children: 0 }

    // when
    const parsed = resolveOmoTaskSettings(input, () => 16)

    // then
    expect(parsed.residency_max_children).toBe(0)
  })

  test('#given "unlimited" on a concurrency field #when task settings parse #then only numbers are accepted', () => {
    // given
    const input = { default_concurrency: "unlimited" }

    // when
    const result = OmoTaskSettingsSchema.safeParse(input)

    // then
    expect(result.success).toBe(false)
    if (result.success) throw new Error("Expected a string concurrency to fail")
    expect(result.error.issues.map((issue) => issue.path.join(".")).join(",")).toContain("default_concurrency")
  })

  test("#given negative or fractional concurrency caps #when task settings parse #then each field is rejected", () => {
    // given
    const inputs = [
      { default_concurrency: -1 },
      { default_concurrency: 1.5 },
      { provider_concurrency: { anthropic: -1 } },
      { provider_concurrency: { anthropic: 1.5 } },
      { model_concurrency: { "anthropic/opus": -1 } },
      { model_concurrency: { "anthropic/opus": 1.5 } },
      { residency_max_children: -1 },
      { residency_max_children: 1.5 },
    ]

    // when
    const results = inputs.map((input) => ({
      settings: OmoTaskSettingsSchema.safeParse(input).success,
      layer: OmoTaskSettingsLayerSchema.safeParse(input).success,
    }))

    // then
    expect(results).toEqual(inputs.map(() => ({ settings: false, layer: false })))
  })
})

describe("OmoTaskSettingsSchema resident idle timeout", () => {
  test("#given absent retention #when resolved #then the approved default and expunge TTL stay independent", () => {
    expect(OmoTaskSettingsSchema.parse({})).toMatchObject({ resident_idle_timeout_ms: 900000, ttl_ms: 86400000 })
    expect(resolveOmoTaskSettings({ resident_idle_timeout_ms: 37 })).toMatchObject({
      resident_idle_timeout_ms: 37,
      ttl_ms: 86400000,
    })
    expect(OmoTaskSettingsLayerSchema.parse({})).not.toHaveProperty("resident_idle_timeout_ms")
  })
  test("#given positive safe integer milliseconds #when each boundary parses #then values are preserved", () => {
    for (const value of [1, 37, 900000, Number.MAX_SAFE_INTEGER]) {
      expect(OmoTaskSettingsSchema.parse({ resident_idle_timeout_ms: value })).toHaveProperty(
        "resident_idle_timeout_ms",
        value,
      )
      expect(OmoTaskSettingsLayerSchema.parse({ resident_idle_timeout_ms: value })).toEqual({
        resident_idle_timeout_ms: value,
      })
    }
  })
  test("#given invalid durations #when each schema boundary parses #then no disable sentinel or coercion is accepted", () => {
    for (const value of [0, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "37", "unlimited", null]) {
      expect(OmoTaskSettingsSchema.safeParse({ resident_idle_timeout_ms: value }).success).toBe(false)
      expect(OmoTaskSettingsLayerSchema.safeParse({ resident_idle_timeout_ms: value }).success).toBe(false)
    }
  })
})

describe("OmoTaskSettingsSchema host shard prewarm", () => {
  test("#given no prewarm override #when task settings parse #then the session's host warms on its first delegation intent", () => {
    expect(OmoTaskSettingsSchema.parse({}).host_shard_prewarm).toBe("intent")
    expect(OmoTaskSettingsSchema.parse({ host_shard_prewarm: "off" }).host_shard_prewarm).toBe("off")
    expect(OmoTaskSettingsLayerSchema.parse({})).not.toHaveProperty("host_shard_prewarm")
  })

  test("#given first-turn prewarm #when task settings parse #then the value is preserved", () => {
    expect(OmoTaskSettingsSchema.parse({ host_shard_prewarm: "first-turn" }).host_shard_prewarm).toBe("first-turn")
    expect(OmoTaskSettingsLayerSchema.parse({ host_shard_prewarm: "session-start" })).toEqual({
      host_shard_prewarm: "session-start",
    })
    expect(OmoTaskSettingsLayerSchema.parse({ host_shard_prewarm: "intent" })).toEqual({
      host_shard_prewarm: "intent",
    })
  })

  test("#given invalid prewarm or sharding keys #when task settings parse #then the dotted paths are rejected", () => {
    const invalidPrewarm = OmoConfigSchema.safeParse({ task: { host_shard_prewarm: "always" } })
    const invalidSharding = OmoConfigSchema.safeParse({ task: { host_sharding: "off" } })

    expect(invalidPrewarm.success).toBe(false)
    expect(invalidSharding.success).toBe(false)
    if (!invalidPrewarm.success && !invalidSharding.success) {
      expect(invalidPrewarm.error.issues.map((issue) => issue.path.join(".")).join(",")).toContain("host_shard_prewarm")
      expect(
        invalidSharding.error.issues.map((issue) => `${issue.path.join(".")}:${issue.message}`).join(","),
      ).toContain("host_sharding")
    }
  })
})

describe("OmoTaskSettingsSchema warnings", () => {
  test("#given no warning suppression override #when task settings parse #then unavailable categories warnings default on", () => {
    // given
    const input = {}

    // when
    const parsed: OmoTaskSettings = OmoTaskSettingsSchema.parse(input)

    // then
    expect(parsed.warnings?.unavailable_categories).toBe(true)
  })

  test("#given an explicit warning suppression override #when task settings parse #then the false override is preserved", () => {
    // given
    const input = { warnings: { unavailable_categories: false } }

    // when
    const parsed = OmoTaskSettingsSchema.parse(input)

    // then
    expect(parsed.warnings?.unavailable_categories).toBe(false)
  })

  test("#given a non-boolean warning suppression override #when task settings parse #then validation fails at the nested path", () => {
    // given
    const input = { warnings: { unavailable_categories: "nope" } }

    // when
    const result = OmoTaskSettingsSchema.safeParse(input)

    // then
    expect(result.success).toBe(false)
    if (result.success) throw new Error("Expected task settings parsing to fail")
    expect(result.error.issues.map((issue) => issue.path.join(".")).join(",")).toContain(
      "warnings.unavailable_categories",
    )
  })
})

describe("OmoTaskSettingsSchema reattach", () => {
  test(" w2reattach #given no reconcile override #when task settings parse #then reattach remains enabled by absence", () => {
    // given
    const input = {}

    // when
    const parsed: OmoTaskSettings = OmoTaskSettingsSchema.parse(input)

    // then
    expect(parsed.reattach_on_reconcile).toBeUndefined()
  })

  test(" w2reattach #given reattach is disabled #when task settings parse #then the false override is preserved", () => {
    // given
    const input = { reattach_on_reconcile: false }

    // when
    const parsed = OmoTaskSettingsSchema.parse(input)

    // then
    expect(parsed.reattach_on_reconcile).toBe(false)
  })
})

describe("OmoTaskSettingsSchema resume_children", () => {
  test("#given no resume_children key #when task settings parse #then resume_children defaults to true", () => {
    // given
    const input = {}

    // when
    const parsed: OmoTaskSettings = OmoTaskSettingsSchema.parse(input)

    // then
    expect(parsed.resume_children).toBe(true)
  })

  test("#given resume_children explicitly false #when task settings parse #then the false override is preserved", () => {
    // given
    const input = { resume_children: false }

    // when
    const parsed: OmoTaskSettings = OmoTaskSettingsSchema.parse(input)

    // then
    expect(parsed.resume_children).toBe(false)
  })

  test("#given resume_children explicitly true #when task settings parse #then true is preserved", () => {
    // given
    const input = { resume_children: true }

    // when
    const parsed: OmoTaskSettings = OmoTaskSettingsSchema.parse(input)

    // then
    expect(parsed.resume_children).toBe(true)
  })

  test("#given resume_children with non-boolean value #when task settings parse #then validation fails", () => {
    // given
    const input = { resume_children: "yes" }

    // when
    const result = OmoTaskSettingsSchema.safeParse(input)

    // then
    expect(result.success).toBe(false)
    if (result.success) throw new Error("Expected parsing to fail")
    expect(result.error.issues.map((issue) => issue.path.join(".")).join(",")).toContain("resume_children")
  })
})

describe("OmoTaskSettingsSchema dag block", () => {
  test("#given no dag overrides #when task settings parse #then the dag block fills every documented default", () => {
    // given
    const input = { dag: {} }

    // when
    const parsed: OmoTaskSettings = OmoTaskSettingsSchema.parse(input)

    // then
    expect(parsed.dag).toEqual({
      max_nodes_per_run: 64,
      max_runs_per_session: 16,
      subscriber_ring: 1000,
      heartbeat_ms: 15000,
      history_default_limit: 256,
      history_max_limit: 1000,
      retention_days: 7,
      max_prompt_bytes: 262144,
    })
  })

  test("#given the dag block is omitted entirely #when task settings parse #then dag stays absent rather than materializing", () => {
    // given
    const input = {}

    // when
    const parsed: OmoTaskSettings = OmoTaskSettingsSchema.parse(input)

    // then
    expect(parsed.dag).toBeUndefined()
  })

  test("#given a partial dag override #when task settings parse #then the override wins and siblings keep defaults", () => {
    // given
    const input = { dag: { max_nodes_per_run: 8, heartbeat_ms: 500 } }

    // when
    const parsed: OmoTaskSettings = OmoTaskSettingsSchema.parse(input)

    // then
    expect(parsed.dag?.max_nodes_per_run).toBe(8)
    expect(parsed.dag?.heartbeat_ms).toBe(500)
    expect(parsed.dag?.subscriber_ring).toBe(1000)
  })

  test("#given an unknown key inside the dag block #when task settings parse #then the strict schema rejects it", () => {
    // given
    const input = { dag: { max_nodes_per_run: 8, wat: true } }

    // when
    const result = OmoTaskSettingsSchema.safeParse(input)

    // then
    expect(result.success).toBe(false)
    if (result.success) throw new Error("Expected an unknown dag key to fail")
    const issue = result.error.issues.find((candidate) => candidate.path.join(".") === "dag")
    expect(issue?.code).toBe("unrecognized_keys")
    expect(issue !== undefined && issue.code === "unrecognized_keys" ? issue.keys : []).toEqual(["wat"])
  })

  test("#given a non-positive dag bound #when task settings parse #then validation fails at the nested path", () => {
    // given
    const input = { dag: { max_nodes_per_run: 0 } }

    // when
    const result = OmoTaskSettingsSchema.safeParse(input)

    // then
    expect(result.success).toBe(false)
    if (result.success) throw new Error("Expected a non-positive dag bound to fail")
    expect(result.error.issues.map((issue) => issue.path.join(".")).join(",")).toContain("dag.max_nodes_per_run")
  })
})

describe("OmoTaskSettingsLayerSchema dag block", () => {
  test("#given a partial dag layer #when the layer parses #then no defaults are injected", () => {
    // given
    const input = { dag: { heartbeat_ms: 500 } }

    // when
    const parsed = OmoTaskSettingsLayerSchema.parse(input)

    // then
    expect(parsed.dag).toEqual({ heartbeat_ms: 500 })
  })

  test("#given an unknown key inside a dag layer #when the layer parses #then the strict schema rejects it", () => {
    // given
    const input = { dag: { nope: 1 } }

    // when
    const result = OmoTaskSettingsLayerSchema.safeParse(input)

    // then
    expect(result.success).toBe(false)
    if (result.success) throw new Error("Expected an unknown dag layer key to fail")
    const issue = result.error.issues.find((candidate) => candidate.path.join(".") === "dag")
    expect(issue?.code).toBe("unrecognized_keys")
    expect(issue !== undefined && issue.code === "unrecognized_keys" ? issue.keys : []).toEqual(["nope"])
  })
})

// The shared-daemon knobs (plan senpi-task-daemon-host-runner-v2, todo 34). `process_runner`
// selects the host-session runner over the per-child one, `host_engine_policy` says how an engine
// difference on the running daemon is resolved, and `default_execution_mode: "auto"` defers the
// in-process/process choice to the daemon capability check made once per parent session.
describe("OmoTaskSettingsSchema shared-daemon keys", () => {
  test("#given no task block #when task settings parse #then the daemon defaults are host, upgrade and auto", () => {
    // given / when
    const parsed = OmoTaskSettingsSchema.parse({})

    // then
    expect(parsed.process_runner).toBe("host")
    expect(parsed.host_engine_policy).toBe("upgrade")
    expect(parsed.default_execution_mode).toBe("auto")
    expect(parsed.host_idle_exit_ms).toBeUndefined()
  })

  test("#given every daemon key set #when task settings parse #then the explicit values survive", () => {
    // given
    const input = {
      process_runner: "child-process",
      host_engine_policy: "fallback",
      host_idle_exit_ms: 60000,
      default_execution_mode: "in-process",
    }

    // when
    const parsed = OmoTaskSettingsSchema.parse(input)

    // then
    expect(parsed.process_runner).toBe("child-process")
    expect(parsed.host_engine_policy).toBe("fallback")
    expect(parsed.host_idle_exit_ms).toBe(60000)
    expect(parsed.default_execution_mode).toBe("in-process")
  })

  test("#given process_runner 'daemon' #when task settings parse #then it is rejected naming the two accepted values", () => {
    // given / when
    const result = OmoTaskSettingsSchema.safeParse({ process_runner: "daemon" })

    // then
    expect(result.success).toBe(false)
    if (result.success) throw new Error("Expected process_runner 'daemon' to fail")
    const issue = result.error.issues.find((candidate) => candidate.path.join(".") === "process_runner")
    expect(issue?.code).toBe("invalid_value")
    expect(JSON.stringify(issue?.message ?? "")).toContain("host")
    expect(JSON.stringify(issue?.message ?? "")).toContain("child-process")
  })

  test("#given a host_socket key #when task settings parse #then the strict schema rejects it as unknown", () => {
    // given / when
    const result = OmoTaskSettingsSchema.safeParse({ host_socket: "/tmp/rpc.sock" })

    // then
    expect(result.success).toBe(false)
    if (result.success) throw new Error("Expected host_socket to be rejected")
    const issue = result.error.issues.find((candidate) => candidate.code === "unrecognized_keys")
    expect(issue !== undefined && issue.code === "unrecognized_keys" ? issue.keys : []).toEqual(["host_socket"])
  })

  test("#given a non-positive idle exit #when task settings parse #then it is rejected", () => {
    expect(OmoTaskSettingsSchema.safeParse({ host_idle_exit_ms: 0 }).success).toBe(false)
    expect(OmoTaskSettingsSchema.safeParse({ host_idle_exit_ms: 1.5 }).success).toBe(false)
  })

  test("#given a daemon layer #when the layer parses #then the keys pass through with no defaults injected", () => {
    // given / when
    const parsed = OmoTaskSettingsLayerSchema.parse({ process_runner: "host", default_execution_mode: "auto" })

    // then
    expect(parsed.process_runner).toBe("host")
    expect(parsed.default_execution_mode).toBe("auto")
    expect(parsed).not.toHaveProperty("host_engine_policy")
  })

  test("#given the generated json schema #when the daemon keys are looked up #then auto and the runner enum are published", async () => {
    // given
    const schema: unknown = generatedOmoJsonSchema()

    // when
    const task = taskProperties(schema)

    // then
    expect(task["process_runner"]).toMatchObject({ enum: ["host", "child-process"], default: "host" })
    expect(task["host_engine_policy"]).toMatchObject({ enum: ["upgrade", "fallback"], default: "upgrade" })
    expect(task["default_execution_mode"]).toMatchObject({ enum: ["auto", "in-process", "process"], default: "auto" })
    expect(task["host_idle_exit_ms"]).toBeDefined()
  })
})

function taskProperties(schema: unknown): Record<string, unknown> {
  const definitions = schema as { $defs?: Record<string, unknown>; properties?: Record<string, unknown> }
  const task = definitions.properties?.["task"]
  const properties = (task as { properties?: Record<string, unknown> } | undefined)?.properties
  if (properties === undefined) throw new Error("the generated omo schema has no task properties block")
  return properties
}
