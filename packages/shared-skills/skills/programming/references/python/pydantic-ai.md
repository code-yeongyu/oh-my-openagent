# PydanticAI V2

Use current model IDs from the [Pydantic AI Model Registry](https://pydantic.dev/models/).
Keep the model string in one place:

```python
MODEL = "openai:<model-id>"
```

## Agent and capabilities

```python
from pydantic_ai import Agent
from pydantic_ai.capabilities import Instrumentation

agent = Agent(
    MODEL,
    output_type=MyOutputModel,
    deps_type=MyDeps,
    retries={"tools": 2, "output": 1},
    capabilities=[Instrumentation()],
    end_strategy="graceful",
)
```

V2 uses `output_type`, `capabilities`, `toolsets`, and the `retries` mapping.
`instrument`, `builtin_tools`, `history_processors`, `prepare_tools`,
`output_retries`, `tool_retries`, and `mcp_servers` are old constructor paths.
Capabilities include `Instrumentation`, `ProcessHistory`, `PrepareTools`,
`ModelFallback`, and provider-native tools.

Use `@agent.tool` for a `RunContext` tool and `@agent.tool_plain` for a
context-free tool. `MCPToolset` replaces the old MCP server classes:

```python
from pydantic_ai.mcp import MCPToolset

agent = Agent(MODEL, toolsets=[MCPToolset("http://localhost:8000/mcp")])

async with agent:
    result = await agent.run("What is 7 plus 5?")
```

## Output and streaming

Pass a Pydantic model as `output_type` and read `result.output`. Async runs use
`await agent.run`; sync runs use `run_sync`. Streaming uses an async context:

```python
async with agent.run_stream(prompt) as response:
    async for chunk in response.stream_text(delta=True):
        print(chunk, end="")
    output = await response.get_output()
```

`run_stream_events` also requires `async with`. V2 uses `get_output`,
`stream_output`, and `stream_response`; it no longer exposes the old stream
accessors.

## Dependencies

Pass a typed dependency container to `deps_type` and an instance to `deps`:

```python
from dataclasses import dataclass
import httpx
from pydantic_ai import Agent, RunContext


@dataclass(slots=True)  # noqa: MUTABLE_OK
class Deps:
    api_key: str
    http_client: httpx.AsyncClient


agent = Agent(MODEL, deps_type=Deps)


@agent.tool
async def fetch_data(ctx: RunContext[Deps], endpoint: str) -> str:
    response = await ctx.deps.http_client.get(
        endpoint,
        headers={"Authorization": f"Bearer {ctx.deps.api_key}"},
    )
    response.raise_for_status()
    return response.text
```

V2 renames `OpenAIModel` to `OpenAIChatModel`, uses `google:` and
`google-cloud:`, and exposes `ModelProfile` as a `TypedDict`. Serialize
histories with `ModelMessagesTypeAdapter`. For a V1 migration, consult
`docs/migration.md` rather than carrying V1 APIs into new code.
