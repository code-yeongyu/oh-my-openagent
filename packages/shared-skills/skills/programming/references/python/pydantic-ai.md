# PydanticAI Reference (v2.82.0, 2026)

> Canonical patterns for wiring PydanticAI V2 agents (capability-first architecture).
> Source: [ai.pydantic.dev](https://ai.pydantic.dev) and [`pydantic/pydantic-ai@v2.82.0`](https://github.com/pydantic/pydantic-ai/tree/faf7d73d3eef8e9a9859b720652c83002d86ed29) (`faf7d73`).

---

## 1. Agent Constructor

Verified signature ([`pydantic_ai/agent/__init__.py#L1017-L1039`](https://github.com/pydantic/pydantic-ai/blob/faf7d73d3eef8e9a9859b720652c83002d86ed29/pydantic_ai_slim/pydantic_ai/agent/__init__.py#L1017-L1039)):

```python
from pydantic_ai import Agent
from pydantic_ai.capabilities import Instrumentation

agent = Agent(
    'openai:gpt-5',                  # model (Model | KnownModelName | str | None); provider prefix required
    output_type=MyOutputModel,       # structured output type; default=str
    instructions='You are a...',     # static or callable instructions
    system_prompt='Be concise.',     # static system prompt(s)
    deps_type=MyDeps,                # dependency type for static type checking; default=object
    name='my-agent',                 # optional; inferred from variable name if omitted
    description='Handles billing',   # optional; attached as gen_ai.agent.description span attr
    model_settings=None,             # static ModelSettings dict or callable(RunContext) -> ModelSettings
    retries={'tools': 2, 'output': 1},  # int (both budgets) or AgentRetries dict; default=1 for both
    tools=[my_tool],                 # Sequence of Tool objects or plain/ctx functions
    toolsets=[my_toolset],           # Sequence of AbstractToolset / MCPToolset / ToolsetFunc
    capabilities=[Instrumentation()], # composable units bundling tools, hooks, instructions, model settings
    defer_model_check=False,         # set True to skip env-var check at init time
    end_strategy='graceful',         # 'graceful' (V2 default) | 'early' | 'exhaustive'
    tool_timeout=None,               # optional per-tool timeout in seconds
    max_concurrency=None,            # optional concurrency limit for runs
    max_tool_concurrency=None,       # optional concurrency limit for parallel tool calls
)
```

**V2 constructor highlights**:
- `output_type` replaces legacy `result_type`; `retries={'tools': N, 'output': M}` replaces removed `output_retries` / `tool_retries`.
- `instrument=`, `builtin_tools=`, `history_processors=`, `event_stream_handler=`, and `prepare_tools=` moved onto `capabilities=[...]`.
- `mcp_servers=` moved onto `toolsets=[...]`.
- Default `end_strategy` changed from `'early'` (V1) to `'graceful'` (V2) so function tools requested alongside a successful output tool still execute.
- Default generic `deps_type` changed from `None` to `object`.

---

## 2. Model Strings & Provider Prefixes

Format: `<provider>:<model-name>`. A bare model name without a provider prefix raises `UserError` in V2. Choose current model IDs from the [Pydantic AI Model Registry](https://pydantic.dev/models/) rather than hardcoding stale names.

| V2 Provider Prefix | Service | V1 → V2 Change |
|---|---|---|
| `openai:` | OpenAI Responses API | V1 `openai:` used Chat Completions; use `openai-chat:` for Chat Completions or `openai-responses:` to be explicit |
| `anthropic:` | Anthropic Messages API | Unchanged |
| `google:` / `google-interactions:` | Google Developer API | Replaces removed `google-gla:` |
| `google-cloud:` | Google Cloud / Vertex AI | Replaces removed `google-vertex:` / `vertexai:` |
| `bedrock:` / `bedrock-mantle:` | AWS Bedrock | Unchanged |
| `azure:` / `azure-responses:` | Microsoft Azure / Foundry | Unchanged |
| `xai:` | xAI | Replaces removed `grok:` |
| `deepseek:` | DeepSeek | Unchanged |
| `cohere:` | Cohere | Unchanged |
| `groq:` / `cerebras:` / `mistral:` | Inference / model providers | Unchanged (require explicit install extra in V2) |
| `gateway/<provider>:` | Pydantic AI Gateway | `gateway/google-cloud:` replaces `gateway/google-vertex:` |

Model can also be omitted at construction and passed per run: `await agent.run(prompt, model='openai:gpt-5')`.

---

## 3. Capabilities (Core V2 Primitive)

In V2, [`capabilities`](https://github.com/pydantic/pydantic-ai/blob/faf7d73d3eef8e9a9859b720652c83002d86ed29/docs/capabilities/overview.md) are the primary extension mechanism, bundling tools, lifecycle hooks, instructions, model settings, and model selection into reusable units (`pydantic_ai.capabilities`).

```python
from pydantic_ai import Agent
from pydantic_ai.capabilities import (
    DynamicCapability,
    Instrumentation,
    ModelFallback,
    NativeTool,
    PrepareTools,
    ProcessEventStream,
    ProcessHistory,
    RetryOnModelErrors,
)

agent = Agent(
    'openai:gpt-5',
    capabilities=[
        Instrumentation(),
        ModelFallback('anthropic:claude-sonnet-4-6'),
        RetryOnModelErrors(),
        ProcessHistory(my_history_processor),
    ],
)
```

Key built-in capabilities (`pydantic_ai/capabilities/__init__.py`):
- **`Instrumentation(settings=...)`** — OpenTelemetry / Logfire tracing per agent.
- **`NativeTool(...)`**, **`WebSearch(...)`**, **`WebFetch(...)`**, **`ImageGeneration(...)`** — provider-native tools (`WebSearch` / `WebFetch` are native-only by default in V2; pass `local=...` to opt into local fallback).
- **`ProcessHistory(...)`**, **`ProcessEventStream(...)`**, **`PrepareTools(...)`**, **`PrepareOutputTools(...)`** — replace V1 `Agent(...)` hook parameters.
- **`ModelFallback(...)`**, **`SelectModel(...)`**, **`ResolveModelId(...)`** — adaptive model selection and fallback.
- **`DynamicCapability(fn, per_run_step=True)`** — on-demand capabilities that resolve dynamically across run steps (added in `v2.82.0`).

---

## 4. Tools, Toolsets & MCP

### Decorator syntax

```python
from pydantic_ai import Agent, RunContext

agent = Agent('openai:gpt-5', deps_type=str)

@agent.tool                    # receives RunContext as first arg
async def greet(ctx: RunContext[str], name: str) -> str:
    return f"Hello {ctx.deps}, {name}!"

@agent.tool_plain              # no RunContext needed
async def roll_dice(sides: int) -> int:
    import random
    return random.randint(1, sides)
```

> **V2 pitfall (`FunctionToolset`)**: `FunctionToolset.tool()` now raises if the first parameter is not `RunContext`. Use `FunctionToolset.tool_plain()` for context-free tools.

### `RunContext[Deps]`

Verified fields ([`pydantic_ai/_run_context.py`](https://github.com/pydantic/pydantic-ai/blob/faf7d73d3eef8e9a9859b720652c83002d86ed29/pydantic_ai_slim/pydantic_ai/_run_context.py)):

- `ctx.deps` — dependency instance
- `ctx.model` — active `AbstractModel`
- `ctx.usage` / `ctx.usage_limits` — `RunUsage` and optional `UsageLimits`
- `ctx.messages` — conversation history (`list[ModelMessage]`)
- `ctx.retry` / `ctx.max_retries` / `ctx.retries` — retry state
- `ctx.run_step` / `ctx.run_id` / `ctx.conversation_id` — run identifiers
- `ctx.agent` — running `Agent` instance
- `ctx.metadata` / `ctx.model_settings` / `ctx.workspace` — run metadata, settings, workspace
- `ctx.attributed_to(...)` — attribute direct capability hook calls (added in `v2.82.0`)

### Toolsets & MCP (`MCPToolset`)

V2 replaces `MCPServerStdio`, `MCPServerSSE`, `MCPServerStreamableHTTP`, and `FastMCPToolset` with a unified [`MCPToolset`](https://github.com/pydantic/pydantic-ai/blob/faf7d73d3eef8e9a9859b720652c83002d86ed29/docs/mcp/client.md) registered via `Agent(toolsets=[...])`:

```python
from fastmcp.client.transports import StdioTransport
from pydantic_ai import Agent
from pydantic_ai.mcp import MCPToolset

# Streamable HTTP (recommended for remote servers; URLs ending in /sse use SSE)
http_mcp = MCPToolset('http://localhost:8000/mcp')

# Stdio subprocess
stdio_mcp = MCPToolset(StdioTransport(command='python', args=['mcp_server.py']))

agent = Agent('openai:gpt-5', toolsets=[http_mcp, stdio_mcp])

async def main() -> None:
    # Replaces removed Agent.run_mcp_servers()
    async with agent:
        result = await agent.run('What is 7 plus 5?')
        print(result.output)
```

Use `load_mcp_toolsets()` (replaces `load_mcp_servers`) to load multiple servers from config. Install client support with `uv add 'pydantic-ai-slim[mcp]'` (or `pydantic-ai`).

---

## 5. Structured Output

Pass a Pydantic `BaseModel` (or `bool`, `int`, `list[str]`, `ToolOutput(...)`, `NativeOutput(...)`, `PromptedOutput(...)`, etc.) as `output_type`. Access the validated result via `.output`.

```python
from pydantic import BaseModel
from pydantic_ai import Agent

class City(BaseModel):
    name: str
    country: str
    population_millions: float

agent = Agent('openai:gpt-5', output_type=City)
result = agent.run_sync('Tell me about Tokyo')
print(result.output)            # City(name='Tokyo', country='Japan', ...)
print(result.output.name)       # 'Tokyo'
print(result.usage)             # RunUsage property (replaces result.usage() method)
```

---

## 6. Async, Sync & Streaming

Verified signatures ([`pydantic_ai/agent/abstract.py`](https://github.com/pydantic/pydantic-ai/blob/faf7d73d3eef8e9a9859b720652c83002d86ed29/pydantic_ai_slim/pydantic_ai/agent/abstract.py#L600), [`pydantic_ai/result.py`](https://github.com/pydantic/pydantic-ai/blob/faf7d73d3eef8e9a9859b720652c83002d86ed29/pydantic_ai_slim/pydantic_ai/result.py#L739-L1068)):

| Method | Mode | Returns |
|---|---|---|
| `await agent.run(prompt, ...)` | async | `AgentRunResult[OutputDataT]` |
| `agent.run_sync(prompt, ...)` | sync | `AgentRunResult[OutputDataT]` |
| `async with agent.run_stream(prompt, ...) as response:` | async streaming | `StreamedRunResult[AgentDepsT, OutputDataT]` |
| `async with agent.run_stream_events(prompt, ...) as events:` | async event stream | `AgentRunEvents[OutputDataT]` (async context manager only in V2) |

Run methods accept per-run overrides including `deps=`, `model=`, `output_type=`, `instructions=`, `message_history=`, `conversation=`, `conversation_id=`, `user_id=` (added in `v2.82.0`), `retries={'output': N}`, `toolsets=`, `capabilities=`, `usage_limits=`, and `timeout=`.

```python
# Sync
result = agent.run_sync('What is the capital of Italy?')
print(result.output)

# Async
result = await agent.run('What is the capital of France?', user_id='user-42')
print(result.output)

# Streaming text (use delta=True for incremental chunks; default delta=False yields cumulative text)
async with agent.run_stream('What is the capital of the UK?') as response:
    async for chunk in response.stream_text(delta=True):
        print(chunk, end='', flush=True)
    final_output = await response.get_output()
    print('\nFinal:', final_output)

# Streaming events (V2 requires async with)
async with agent.run_stream_events('Summarize today') as events:
    async for event in events:
        ...
```

> **Streaming V2 renames**:
> - `StreamedRunResult` uses `await response.get_output()` (not `response.output`), `response.response` (not `stream.get()`), `response.stream_output()` (not `.stream()`), and `response.stream_response()` (singular, yielding bare `ModelResponse`, replacing `.stream_structured()` / `.stream_responses()`).
> - `run_sync()` wraps the event loop; do not call it inside an active async context.

---

## 7. Dependencies

Use a `@dataclass` container, pass the **type** to `deps_type`, and pass an **instance** to `deps` at run time.

```python
from dataclasses import dataclass
import httpx
from pydantic_ai import Agent, RunContext

@dataclass
class Deps:
    api_key: str
    http_client: httpx.AsyncClient

agent = Agent('openai:gpt-5', deps_type=Deps)

@agent.tool
async def fetch_data(ctx: RunContext[Deps], endpoint: str) -> str:
    r = await ctx.deps.http_client.get(
        endpoint,
        headers={'Authorization': f'Bearer {ctx.deps.api_key}'},
    )
    r.raise_for_status()
    return r.text

async def main() -> None:
    async with httpx.AsyncClient() as client:
        deps = Deps(api_key='sk-...', http_client=client)
        result = await agent.run('Get /users', deps=deps)
        print(result.output)
```

---

## 8. `ModelProfile` & `InstructionDeltaPart` (`v2.82.0`)

### `ModelProfile` is a `TypedDict` in V2

Verified in [`pydantic_ai/profiles/__init__.py#L86-L820`](https://github.com/pydantic/pydantic-ai/blob/faf7d73d3eef8e9a9859b720652c83002d86ed29/pydantic_ai_slim/pydantic_ai/profiles/__init__.py#L86-L820):

- `ModelProfile` and provider subclasses (e.g. `OpenAIModelProfile`) are `TypedDict(total=False)`, **not** dataclasses.
- Read with `profile.get('field', default)` instead of `profile.field`; mutate with `profile['field'] = value`; copy with `{**profile, 'field': value}`; merge with `merge_profile(base, override)`.
- `isinstance(profile, OpenAIModelProfile)` is unsupported on a `TypedDict` — check key presence instead.
- `OpenAIModelProfile`: `openai_supports_sampling_settings` (bool) was replaced by `openai_unsupported_model_settings` (sequence of setting names to drop, e.g. `('temperature', 'top_p')`), and `openai_builtin_tools` was renamed to `openai_native_tools`.
- `v2.82.0` adds `ModelProfile['announcement_omits_quoted_content']` (bool).

### `InstructionDeltaPart` (message history)

Verified in [`pydantic_ai/messages.py#L3745-L3785`](https://github.com/pydantic/pydantic-ai/blob/faf7d73d3eef8e9a9859b720652c83002d86ed29/pydantic_ai_slim/pydantic_ai/messages.py#L3745-L3785):

- `InstructionDeltaPart(id, content, base_hash=None, source=OperatorSource())` records mid-run instruction replacements or withdrawals (`content=None`) in history.
- In `v2.82.0`, authority is stored via `source` (`OperatorSource` vs `CapabilitySource`), with `.authority` derived from `source` (passing `authority=` is deprecated).
- Always serialize/deserialize histories with `ModelMessagesTypeAdapter` and handle unknown/new message parts defensively.

---

## 9. Error Types, Retries & Debugging

```python
from pydantic_ai import Agent, ModelRetry, UnexpectedModelBehavior, capture_run_messages

agent = Agent('openai:gpt-5', retries={'tools': 3, 'output': 2})

@agent.tool_plain
def calc_volume(size: int) -> int:
    if size == 42:
        return size ** 3
    raise ModelRetry('Please try again with size 42.')

with capture_run_messages() as messages:
    try:
        result = agent.run_sync('Get the volume of a box with size 6.')
    except UnexpectedModelBehavior as e:
        print('Error:', e)
        print('Cause:', e.__cause__)
        print('Messages:', messages)
```

- **`ModelRetry`** — raise from a tool, output validator, or capability hook to ask the model to retry.
- **`UnexpectedModelBehavior`** — raised when the retry limit is exceeded or the model API returns an unrecoverable error.
- **`capture_run_messages()`** — records all messages exchanged during a run (in V2, also captures partial requests/responses of an interrupted run with `state='interrupted'`).

---

## 10. Logfire & OpenTelemetry Instrumentation

Configure globally with Logfire, or attach `Instrumentation()` as a capability per agent ([`docs/capabilities/instrumentation.md`](https://github.com/pydantic/pydantic-ai/blob/faf7d73d3eef8e9a9859b720652c83002d86ed29/docs/capabilities/instrumentation.md)):

```python
import logfire
from pydantic_ai import Agent
from pydantic_ai.capabilities import Instrumentation

logfire.configure()

# Option A: Global instrumentation
logfire.instrument_pydantic_ai()  # or Agent.instrument_all()

# Option B: Per-agent via capability (replaces removed Agent(instrument=True))
agent = Agent('openai:gpt-5', capabilities=[Instrumentation()])
```

> **V2 telemetry note**: `InstrumentationSettings(version=1)` was removed (default is version 5). Run spans emit `gen_ai.aggregated_usage.*` by default (`use_aggregated_usage_attribute_names=False` restores V1 attribute names).

---

## 11. V1 → V2 Migration Pitfalls Checklist

Full lookup map: [`docs/migration.md`](https://github.com/pydantic/pydantic-ai/blob/faf7d73d3eef8e9a9859b720652c83002d86ed29/docs/migration.md).

1. **Slimmer default `pydantic-ai` extras**: `bedrock`, `groq`, `mistral`, `cohere`, `xai`, `huggingface`, `temporal`, `ag-ui`, `ui`, and `spec` are no longer installed by bare `uv add pydantic-ai` — add explicit extras (e.g. `uv add 'pydantic-ai[bedrock,groq]'`). `outlines-*`, `vertexai`, `fastmcp`, and `a2a` extras are removed.
2. **Removed `Agent(...)` kwargs**: Replace `instrument=` → `capabilities=[Instrumentation()]`, `builtin_tools=` → `capabilities=[NativeTool(...)]`, `history_processors=` → `capabilities=[ProcessHistory(...)]`, `prepare_tools=` → `capabilities=[PrepareTools(...)]`, `output_retries=` / `tool_retries=` → `retries={'output': N, 'tools': M}`, `mcp_servers=` → `toolsets=[...]`.
3. **Model & provider renames**: `OpenAIModel` → `OpenAIChatModel`, `OpenAIModelSettings` → `OpenAIChatModelSettings`, `GoogleGLAProvider` → `GoogleProvider`, `GoogleVertexProvider` → `GoogleCloudProvider`, `GrokProvider` → `XaiProvider`, `openai:` now defaults to Responses API (`openai-chat:` for Chat Completions), `google-gla:` → `google:`, `google-vertex:` → `google-cloud:`, `grok:` → `xai:`.
4. **Usage & messages renames**: `Usage` → `RunUsage`; `request_tokens`/`response_tokens` → `input_tokens`/`output_tokens`; `UsageLimits(input_tokens_limit=, output_tokens_limit=)`; `BuiltinTool*` → `NativeTool*`; `ModelResponse.price()` → `.cost()`; `FunctionToolCallEvent.call_id` → `.tool_call_id`; `FunctionToolResultEvent.result` → `.part`.
5. **Streaming & context managers**: `agent.run_stream_events(...)` must be entered with `async with`; `Agent.run_mcp_servers()` is replaced by `async with agent:`; `StreamedRunResult` uses `await response.get_output()` and `stream_output()` / `stream_response()`.
6. **Behavior changes without symbol renames**: Default `end_strategy` is now `'graceful'` (not `'early'`), `sequential=True` on a tool is a per-tool barrier, `prepare` callbacks must return `[]` instead of `None`, and `ModelProfile` is a `TypedDict` (not a dataclass).
