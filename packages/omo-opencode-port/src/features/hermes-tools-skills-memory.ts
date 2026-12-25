// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: `hermes-agent` tools/skills_tool.py (SKILLS_LIST_SCHEMA,
// SKILL_VIEW_SCHEMA), tools/skill_manager_tool.py (SKILL_MANAGE_SCHEMA),
// tools/todo_tool.py (TODO_SCHEMA, inline executor), tools/memory_tool.py
// (MEMORY_SCHEMA, inline executor; targets memory|user, one operations
// batch per call, char limits 2200/1375, write-approval gated as one unit),
// tools/session_search_tool.py (SESSION_SEARCH_SCHEMA),
// tools/clarify_tool.py (CLARIFY_SCHEMA, max 5 questions).
// W5 rows H040-H108 (T16-T22). memory is REAL over the W3
// hermes-memory-layers store (HermesMemoryStore) with explicit threat scan
// and write-approval deps (the D11 path in hermes-dispatch); session_search
// is REAL over the W3 hermes-episodic-search service when its state handle
// is reachable; skills/todo/clarify dispatch to injected deps (W6 owns
// skill mechanics, boulder/goal substrate owns todos) with exact-name
// refusals. No timers, no network, no fabricated output.
//
// Service deps (factory field -> ctx.services key -> refusal code):
//   skillsIndex      -> "hermes-skills-index-service"      -> hermes_skills_index_service_missing
//   skillAuthoring   -> "hermes-skill-authoring-service"   -> hermes_skill_manage_service_missing
//   todoService      -> "hermes-todo-service" (or "boulder") -> hermes_todo_list_service_missing
//   episodicSearch   -> "hermes-episodic-search"           -> hermes_episodic_search_service_missing
//   stateHandle      -> "hermes-state-db" default scope    -> hermes_state_db_service_missing
//   ask              -> callCtx.ask (host ask surface)      -> hermes_clarify_ask_service_missing
//   writeApprove     -> "hermes-memory-write-approve"      -> hermes_memory_write_approval_missing

import { join } from "node:path"
import type { V1ToolDefinition } from "../kernel/host-types.ts"
import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import type { HermesDispatchHandler } from "./hermes-dispatch.ts"
import {
  HermesMemoryStore,
  scanForThreats,
  type MemoryBatchOperation,
  type MemoryTarget,
} from "./hermes-memory-layers.ts"
import type { HermesStateHandle } from "./hermes-state-db.ts"
import type { SessionSearchArgs } from "./hermes-episodic-search.ts"

export const HERMES_SKILLS_MEMORY_TOOL_NAMES = [
  "skills_list",
  "skill_view",
  "skill_manage",
  "todo_list",
  "memory",
  "session_search",
  "clarify",
] as const

export interface HermesToolSchemaDef {
  name: string
  description: string
  parameters: Record<string, unknown>
}

const memoryOperationSchema = {
  type: "object",
  properties: {
    action: { type: "string", enum: ["add", "replace", "remove", "patch"] },
    content: { type: "string" },
    old_text: { type: "string" },
    new_text: { type: "string" },
  },
  required: ["action"],
}

export const HERMES_SKILLS_MEMORY_SCHEMAS: Record<string, HermesToolSchemaDef> = {
  skills_list: {
    name: "skills_list",
    description: "List available skills (name + description), optionally filtered by category. No pagination by design: the model must see the whole list.",
    parameters: {
      type: "object",
      properties: {
        category: { type: "string" },
      },
      required: [],
    },
  },
  skill_view: {
    name: "skill_view",
    description: "Load a skill's SKILL.md, or one linked reference/template/script with file_path. First call returns SKILL.md plus a linked_files index.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string" },
        file_path: { type: "string" },
      },
      required: ["name"],
    },
  },
  skill_manage: {
    name: "skill_manage",
    description: "Create/patch/delete skills and their supporting files. operations is one ordered batch; each op names its skill and carries only its own action fields (create{content,category}, patch{old_string,new_string,replace_all,file_path} or full-rewrite patch{content}, write_file{file_path,file_content}, remove_file{file_path}, delete{absorbed_into}). Read-before-write is enforced by the authoring engine (W6).",
    parameters: {
      type: "object",
      properties: {
        operations: {
          type: "array",
          items: {
            type: "object",
            properties: {
              action: { type: "string", enum: ["create", "patch", "write_file", "remove_file", "delete"] },
              name: { type: "string" },
              content: { type: "string" },
              category: { type: "string" },
              old_string: { type: "string" },
              new_string: { type: "string" },
              replace_all: { type: "boolean" },
              file_path: { type: "string" },
              file_content: { type: "string" },
              absorbed_into: { type: "string" },
            },
            required: ["action", "name"],
          },
        },
      },
      required: ["operations"],
    },
  },
  todo_list: {
    name: "todo_list",
    description: "Track a multi-step (3+) task list in-session. todos replaces or merges into the session list (merge=true merges, default replaces).",
    parameters: {
      type: "object",
      properties: {
        todos: { type: "array", items: { type: "object" } },
        merge: { type: "boolean" },
      },
      required: [],
    },
  },
  memory: {
    name: "memory",
    description: "Save durable facts (target='memory', MEMORY.md) and user-profile facts (target='user', USER.md). All changes to one target go in ONE call as an operations batch of {action: add|replace|remove|patch, content, old_text, new_text}; the batch is write-approval gated as one unit and threat-scanned. Char limits are enforced by the W3 store on the batch result.",
    parameters: {
      type: "object",
      properties: {
        target: { type: "string", enum: ["memory", "user"] },
        operations: { type: "array", items: memoryOperationSchema },
      },
      required: ["target", "operations"],
    },
  },
  session_search: {
    name: "session_search",
    description: "Search/read past Hermes conversations (FTS5) with detail control, or scroll inside one session. Arg shapes: query (discovery), query+session_id (search-in-session), session_id (read head/tail), session_id+around_message_id (scroll), empty (browse).",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string" },
        limit: { type: "integer" },
        offset: { type: "integer" },
        sort: { type: "string", enum: ["relevance", "newest", "oldest"] },
        detail: { type: "string", enum: ["none", "content"] },
        after: { type: "number" },
        before: { type: "number" },
        exclude_session_ids: { type: "array", items: { type: "string" } },
        session_id: { type: "string" },
        around_message_id: { type: "integer" },
        window: { type: "integer" },
        role_filter: { type: "array", items: { type: "string" } },
        profile: { type: "string" },
        head: { type: "integer" },
        tail: { type: "integer" },
      },
      required: [],
    },
  },
  clarify: {
    name: "clarify",
    description: "Ask the user one or more decisions/feedback questions and return answers in-turn. questions entries are {question, choices?, multi_select?}, max 5. Surfaces without a question UI must not silently drop a choice.",
    parameters: {
      type: "object",
      properties: {
        questions: {
          type: "array",
          maxItems: 5,
          items: {
            type: "object",
            properties: {
              question: { type: "string" },
              choices: { type: "array", items: { type: "string" } },
              multi_select: { type: "boolean" },
            },
            required: ["question"],
          },
        },
      },
      required: ["questions"],
    },
  },
}

export type HermesSkillsMemoryService =
  | ((args: Record<string, unknown>) => Promise<unknown>)
  | Record<string, unknown>

export type HermesMemoryWriteApprove = (input: {
  tool: string
  args: Record<string, unknown>
  operations: readonly MemoryBatchOperation[]
}) => Promise<boolean> | boolean

export interface HermesSkillsMemoryDeps {
  skillsIndex?: HermesSkillsMemoryService
  skillAuthoring?: HermesSkillsMemoryService
  todoService?: HermesSkillsMemoryService
  episodicSearch?: HermesSkillsMemoryService
  stateHandle?: HermesStateHandle
  /** Ask dep override; default is the host ToolContext.ask surfaced on the call ctx. */
  ask?: (input: Record<string, unknown>) => Promise<unknown>
  /** W3 memory home override (profile home holding memories/MEMORY.md + USER.md). */
  home?: string
  memoryStore?: HermesMemoryStore
  /** D11 write-approval dep for memory writes. Absent everywhere = refuse by exact name. */
  writeApprove?: HermesMemoryWriteApprove
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function servicesFrom(callCtx: Record<string, unknown>): Map<string, unknown> | undefined {
  const candidate = callCtx["services"]
  return candidate instanceof Map ? candidate : undefined
}

function refusal(code: string, tool: string, depKey: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ok: false,
    code,
    error: `${code}: tool '${tool}' requires the injected dep '${depKey}'; none was provided, so the call is refused instead of inventing output`,
    tool,
    missingDep: depKey,
    ...extra,
  }
}

async function invokeService(
  service: unknown,
  args: Record<string, unknown>,
  methods: readonly string[],
): Promise<unknown> {
  if (typeof service === "function") {
    return await (service as (a: Record<string, unknown>) => Promise<unknown>)(args)
  }
  if (isRecord(service)) {
    for (const method of methods) {
      const fn = service[method]
      if (typeof fn === "function") {
        return await (fn as (a: Record<string, unknown>) => Promise<unknown>).call(service, args)
      }
    }
  }
  throw new Error("service dep is present but not callable (no function or known method)")
}

function stringField(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key]
  return typeof value === "string" && value !== "" ? value : undefined
}

export function createHermesSkillsMemoryHandlers(deps: HermesSkillsMemoryDeps = {}): Record<string, HermesDispatchHandler> {
  let cachedStore: HermesMemoryStore | undefined = deps.memoryStore

  const storeFor = (callCtx: Record<string, unknown>): HermesMemoryStore => {
    if (cachedStore !== undefined) return cachedStore
    const services = servicesFrom(callCtx)
    const layers = services?.get("hermes-memory-layers")
    const home = deps.home ?? (typeof callCtx["profileHome"] === "string" ? (callCtx["profileHome"] as string) : undefined)
    if (isRecord(layers) && typeof layers["createStore"] === "function") {
      const createStore = layers["createStore"] as (h?: string) => HermesMemoryStore
      cachedStore = home !== undefined ? createStore(home) : createStore()
      return cachedStore
    }
    const resolvedHome = home ?? join(String(callCtx["dataDir"] ?? process.cwd()), "hermes")
    cachedStore = new HermesMemoryStore(resolvedHome)
    cachedStore.loadFromDisk()
    return cachedStore
  }

  const skillsList: HermesDispatchHandler = async (args, callCtx) => {
    const dep = deps.skillsIndex ?? servicesFrom(callCtx)?.get("hermes-skills-index-service")
    if (dep === undefined) return refusal("hermes_skills_index_service_missing", "skills_list", "hermes-skills-index-service")
    return invokeService(dep, args, ["list", "execute"])
  }

  const skillView: HermesDispatchHandler = async (args, callCtx) => {
    const dep = deps.skillsIndex ?? servicesFrom(callCtx)?.get("hermes-skills-index-service")
    if (dep === undefined) return refusal("hermes_skills_index_service_missing", "skill_view", "hermes-skills-index-service")
    return invokeService(dep, args, ["view", "execute"])
  }

  const skillManage: HermesDispatchHandler = async (args, callCtx) => {
    const dep = deps.skillAuthoring ?? servicesFrom(callCtx)?.get("hermes-skill-authoring-service")
    if (dep === undefined) return refusal("hermes_skill_manage_service_missing", "skill_manage", "hermes-skill-authoring-service")
    return invokeService(dep, args, ["manage", "execute"])
  }

  const todoList: HermesDispatchHandler = async (args, callCtx) => {
    const services = servicesFrom(callCtx)
    const dep = deps.todoService ?? services?.get("hermes-todo-service") ?? services?.get("boulder")
    if (dep === undefined) return refusal("hermes_todo_list_service_missing", "todo_list", "hermes-todo-service")
    return invokeService(dep, { ...args, sessionID: callCtx["sessionID"] }, ["setTodos", "execute", "run"])
  }

  const memory: HermesDispatchHandler = async (args, callCtx) => {
    const targetRaw = args["target"]
    const target: MemoryTarget = targetRaw === "user" ? "user" : "memory"
    const rawOps = args["operations"]
    const operations: MemoryBatchOperation[] = []
    if (Array.isArray(rawOps)) {
      for (const op of rawOps) {
        if (!isRecord(op)) continue
        operations.push({
          action: typeof op["action"] === "string" ? (op["action"] as string) : "add",
          ...(typeof op["content"] === "string" ? { content: op["content"] as string } : {}),
          ...(typeof op["new_text"] === "string" ? { newText: op["new_text"] as string } : {}),
          ...(typeof op["old_text"] === "string" ? { oldText: op["old_text"] as string } : {}),
        })
      }
    } else if (typeof args["action"] === "string") {
      operations.push({
        action: args["action"] as string,
        ...(typeof args["content"] === "string" ? { content: args["content"] as string } : {}),
        ...(typeof args["old_text"] === "string" ? { oldText: args["old_text"] as string } : {}),
      })
    }
    if (operations.length === 0) {
      return { ok: false, code: "missing_argument", error: "memory_memory_missing_operations: memory requires a non-empty operations batch", tool: "memory" }
    }
    // D11 explicit threat scan (the W3 store scans again on commit; this is
    // the handler-level gate the funnel's D11 stage also enforces).
    const findings = new Set<string>()
    for (const op of operations) {
      for (const text of [op.content, op.newText]) {
        if (typeof text === "string") for (const f of scanForThreats(text)) findings.add(f)
      }
    }
    if (findings.size > 0) {
      return {
        ok: false,
        code: "hermes_memory_threat_scan_refused",
        error: `hermes_memory_threat_scan_refused: memory write refused before approval; content matched threat pattern(s): ${[...findings].join(", ")}`,
        tool: "memory",
        findings: [...findings],
      }
    }
    const services = servicesFrom(callCtx)
    const approveCandidate = services?.get("hermes-memory-write-approve")
    const approve: HermesMemoryWriteApprove | undefined =
      deps.writeApprove ??
      (typeof approveCandidate === "function" ? (approveCandidate as HermesMemoryWriteApprove) : undefined)
    if (approve === undefined) {
      return refusal("hermes_memory_write_approval_missing", "memory", "hermes-memory-write-approve")
    }
    const approved = await approve({ tool: "memory", args, operations })
    if (approved !== true) {
      return {
        ok: false,
        code: "hermes_memory_write_approval_refused",
        error: "hermes_memory_write_approval_refused: the write-approval dep refused this memory batch; nothing was written",
        tool: "memory",
      }
    }
    const store = storeFor(callCtx)
    const result = await store.applyBatch(target, operations)
    return { ...result, tool: "memory" }
  }

  const sessionSearch: HermesDispatchHandler = async (args, callCtx) => {
    const services = servicesFrom(callCtx)
    const dep = deps.episodicSearch ?? services?.get("hermes-episodic-search")
    if (dep === undefined) return refusal("hermes_episodic_search_service_missing", "session_search", "hermes-episodic-search")
    let handle: HermesStateHandle | undefined = deps.stateHandle
    if (handle === undefined) {
      const stateSvc = services?.get("hermes-state-db")
      const direct = services?.get("hermes-state-handle")
      if (isRecord(direct) && typeof direct["appendTranscriptTurn"] === "function") {
        handle = direct as unknown as HermesStateHandle
      } else if (isRecord(stateSvc) && typeof stateSvc["open"] === "function" && typeof stateSvc["defaultScope"] === "function") {
        const open = stateSvc["open"] as (scope: unknown) => HermesStateHandle
        const defaultScope = stateSvc["defaultScope"] as () => unknown
        handle = open(defaultScope())
      }
    }
    if (handle === undefined) return refusal("hermes_state_db_service_missing", "session_search", "hermes-state-db")
    const searchArgs: SessionSearchArgs = {
      ...(stringField(args, "query") !== undefined ? { query: stringField(args, "query") } : {}),
      ...(stringField(args, "session_id") !== undefined ? { sessionId: stringField(args, "session_id") } : {}),
      ...(typeof args["around_message_id"] === "number" ? { aroundMessageId: args["around_message_id"] as number } : {}),
      ...(typeof args["window"] === "number" ? { window: args["window"] as number } : {}),
      ...(typeof args["limit"] === "number" ? { limit: args["limit"] as number } : {}),
      ...(typeof args["offset"] === "number" ? { offset: args["offset"] as number } : {}),
      ...(typeof args["sort"] === "string" ? { sort: args["sort"] as SessionSearchArgs["sort"] } : {}),
      ...(typeof args["detail"] === "string" ? { detail: args["detail"] as SessionSearchArgs["detail"] } : {}),
      ...(Array.isArray(args["exclude_session_ids"]) ? { excludeSessionIds: (args["exclude_session_ids"] as unknown[]).filter((v): v is string => typeof v === "string") } : {}),
      ...(typeof args["head"] === "number" ? { head: args["head"] as number } : {}),
      ...(typeof args["tail"] === "number" ? { tail: args["tail"] as number } : {}),
      ...(stringField(args, "profile") !== undefined ? { profile: stringField(args, "profile") } : {}),
    }
    if (typeof dep === "function") {
      return await (dep as (a: Record<string, unknown>) => Promise<unknown>)({ handle, args: searchArgs })
    }
    if (isRecord(dep) && typeof dep["search"] === "function") {
      const search = dep["search"] as (handle: HermesStateHandle, a: SessionSearchArgs, opts?: Record<string, unknown>) => Promise<unknown>
      return await search(handle, searchArgs, {
        ...(typeof callCtx["sessionID"] === "string" ? { currentSessionId: callCtx["sessionID"] as string } : {}),
      })
    }
    throw new Error("hermes-episodic-search service dep is present but has no callable search")
  }

  const clarify: HermesDispatchHandler = async (args, callCtx) => {
    const raw = args["questions"]
    if (!Array.isArray(raw) || raw.length === 0) {
      return { ok: false, code: "missing_argument", error: "clarify requires a non-empty questions array", tool: "clarify" }
    }
    if (raw.length > 5) {
      return { ok: false, code: "hermes_clarify_too_many_questions", error: `hermes_clarify_too_many_questions: clarify accepts at most 5 questions, got ${raw.length}`, tool: "clarify" }
    }
    const questions = raw.map((entry, index) => {
      const rec = isRecord(entry) ? entry : {}
      return {
        id: `q${index}`,
        question: typeof rec["question"] === "string" ? (rec["question"] as string) : "",
        ...(Array.isArray(rec["choices"]) ? { choices: rec["choices"].filter((v): v is string => typeof v === "string"), choices_offered: rec["choices"].filter((v): v is string => typeof v === "string") } : {}),
        ...(rec["multi_select"] === true ? { multi_select: true } : {}),
      }
    })
    const askCandidate = callCtx["ask"]
    const ask: ((input: Record<string, unknown>) => Promise<unknown>) | undefined =
      deps.ask ?? (typeof askCandidate === "function" ? (askCandidate as (i: Record<string, unknown>) => Promise<unknown>) : undefined)
    if (ask === undefined) return refusal("hermes_clarify_ask_service_missing", "clarify", "ask")
    const answers = await ask({ questions, sessionID: callCtx["sessionID"] })
    return { answers, questions }
  }

  return {
    skills_list: skillsList,
    skill_view: skillView,
    skill_manage: skillManage,
    todo_list: todoList,
    memory,
    session_search: sessionSearch,
    clarify,
  }
}

export function parseHermesToolsSkillsMemoryConfig(input: unknown): Record<string, unknown> {
  if (input !== null && typeof input === "object" && !Array.isArray(input)) {
    return input as Record<string, unknown>
  }
  return {}
}

export function createHermesToolsSkillsMemoryFeature(deps: HermesSkillsMemoryDeps = {}): MicroFeature<Record<string, unknown>> {
  return defineFeature<Record<string, unknown>>({
    name: "hermes-tools-skills-memory",
    apiVersion: 1,
    provides: ["hermes-tools-skills-memory"],
    configSchema: { parse: parseHermesToolsSkillsMemoryConfig },
    claims: { tools: [...HERMES_SKILLS_MEMORY_TOOL_NAMES] },
    init(ctx: FeatureContext<Record<string, unknown>>) {
      const handlers = createHermesSkillsMemoryHandlers({
        ...deps,
        home: deps.home ?? join(ctx.paths?.dataDir ?? "", "hermes"),
      })
      const tools: Record<string, V1ToolDefinition> = {}
      for (const name of HERMES_SKILLS_MEMORY_TOOL_NAMES) {
        const schema = HERMES_SKILLS_MEMORY_SCHEMAS[name]!
        const handler = handlers[name]!
        tools[name] = {
          description: schema.description,
          args: schema.parameters,
          execute: async (args: Record<string, unknown>, toolCtx: { sessionID: string; ask?: (input: unknown) => Promise<unknown> }) =>
            handler(args, {
              sessionID: toolCtx.sessionID,
              tool: name,
              services: ctx.services,
              dataDir: ctx.paths?.dataDir,
              ...(typeof toolCtx.ask === "function" ? { ask: toolCtx.ask } : {}),
            }),
        }
      }
      ctx.services.set("hermes-tools-skills-memory", { handlers, schemas: HERMES_SKILLS_MEMORY_SCHEMAS })
      return { tools }
    },
  })
}
