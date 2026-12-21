# Python Programmer

Modern Python: type-strict, stack-first, and async-correct.

## Tooling

| Category | Use | Never |
|---|---|---|
| Package manager | `uv` | pip, poetry, conda, pipenv |
| Type checker | `basedpyright` (`typeCheckingMode = "all"`) | pyright, mypy |
| Linter + formatter | `ruff` (`select = ["ALL"]`) | flake8, black, isort, autopep8 |
| Async runtime | `anyio` | `import asyncio` |
| Data | `polars` + `duckdb` + `numpy` | pandas |
| Web framework | FastAPI + Pydantic v2 | Flask, Django REST |
| ORM | SQLAlchemy 2.x async | Django ORM, Tortoise |
| HTTP client | [`httpx2`](https://github.com/pydantic/httpx2) | requests, aiohttp, httpx |
| Testing | `pytest` | unittest |
| CLI | `typer` + `rich` | argparse, click, fire |

The CI gate is `ruff format --check . && ruff check . && basedpyright && pytest`.
For a project without an existing strict configuration, load `pyproject-strict.md`
before writing the first new module.

## Hard rules

1. **Immutable by default.** Use `@dataclass(frozen=True, slots=True)` for internal
   values and `ConfigDict(frozen=True)` for Pydantic models. Exceptions are not
   frozen: exception machinery assigns `__traceback__` and `__notes__`.
   ORM models, builders, accumulators, and settings may be mutable when their
   docstrings explain why; use `# noqa: MUTABLE_OK` where required.
2. **Use domain types.** Brand distinct primitives with `NewType`; use `StrEnum`
   or `Literal` for closed sets, `Decimal` for money, timezone-aware `datetime`
   for instants, `timedelta` for spans, and `Path` for filesystem locations.
   Parameterize every generic and accept read-only shapes where possible.
3. **Parse at boundaries.** Convert untrusted input to a typed value once.
   Inside the boundary, rely on the type guarantee.
4. **Use `match` for variant discrimination.** `if` is for booleans, ranges, and
   predicates; variants use exhaustive `match/case` ending in
   `case unreachable: assert_never(unreachable)`.
5. **Prefer Protocol.** Use `ABC` only when shared implementation is part of the
   contract. Public dict shapes use `TypedDict` or a model, never bare `dict`.
6. **Annotate every function.** `basedpyright` in `all` mode plus ruff `ANN`
   enforces parameter and return annotations. `X | Y` replaces `Union` and
   `Optional`.
7. **Use typed errors.** Define exceptions with typed fields and a `__str__`
   method; use union results when a nearby caller must handle expected outcomes.
   Pydantic validators are the exception: raise `ValueError` inside a validator
   so Pydantic can report the field error.
8. **Keep effects at the edge.** Use context managers for resources, explicit
   `None` in signatures, and `Final` for module constants.
9. **No escape hatches.** Do not use `Any`, `object` as an annotation, `cast`,
   `type: ignore`, or broad catches. A top-level boundary may catch broadly only
   with `# noqa: BROAD_EXCEPT_OK`, logging and re-raising.

## Async and pools

- Use `anyio.create_task_group`; do not fire-and-forget.
- Concurrency caps use `anyio.CapacityLimiter`; mutual exclusion counts use
  `anyio.Semaphore`.
- I/O-bound blocking calls use `anyio.to_thread.run_sync`; CPU-bound work uses
  `anyio.to_process.run_sync`.
- Bound every wait. Process-pool functions are module-level, receive plain data,
  and use a `spawn` multiprocessing context.
- Load `async-anyio.md` for cancellation, timeout, stream, and task-result
  patterns.

## Data containers

| Situation | Use |
|---|---|
| User input or API request/response | `pydantic.BaseModel` (`frozen=True`) |
| Internal value object | `@dataclass(frozen=True, slots=True)` |
| Multiple outcomes | Union of frozen dataclasses + exhaustive `match` |
| JSON or `**kwargs` dict shape | `TypedDict` |
| Fixed constants | `StrEnum` / `IntEnum` |
| Distinct primitive | `NewType` |
| Contract | `Protocol` |
| Contract with shared implementation | `ABC` |
| SQLAlchemy model | `Mapped[]` (`# noqa: MUTABLE_OK`) |
| Environment configuration | `pydantic-settings BaseSettings` |

Use `polars` + `duckdb` + `numpy` for data work; load `data-processing.md` for
the dependency and row-access details. Load `data-modeling.md` when choosing a
container at a trust boundary.

## Libraries

| Domain | Default | Note |
|---|---|---|
| CLI / output | `typer` + `rich` | typed commands and terminal rendering |
| HTTP | `httpx2[http2,brotli,zstd]` | load `httpx2-optimization.md` for long-lived clients |
| Validation | `pydantic` v2 | `model_dump_json()` for model-shaped JSON |
| Web API | `fastapi` | declare a return type or `response_model` on every route |
| ORM / Postgres | SQLAlchemy 2.x async + `asyncpg` | `Mapped[]` models |
| AI agents | `pydantic-ai` | load `pydantic-ai.md` |
| TUI | `textual` | load `textual-tui.md` |
| Logging | `rich.logging.RichHandler` | use `structlog` in production |

For raw dict/list or mixed JSON hot paths, `orjson` remains useful; load
`orjson-stack.md`. Load `fastapi-stack.md` for the complete web stack.

## Existing codebases

When editing an existing file that doesn't follow these rules: **write new code in strict style, don't refactor existing code in the same change.** The one exception is the 250 pure-LOC ceiling: if your edit adds lines to a file already over it, split the unit you are touching into its own file first (see [`../code-smells.md`](../code-smells.md) Smell 1); everything else waits for a separate change. Mixing feature work with style migration makes reviews harder and bugs likelier.

## Scaffolding and references

```bash
bun run ../../scripts/python/new-project.ts myproject
bun run ../../scripts/python/new-project.ts myproject --path ./workspace
bun run ../../scripts/python/new-project.ts myproject --lib
bun run ../../scripts/python/new-script.ts my_tool --deps rich
```

`new-project.ts` creates with `uv init` and writes the strict `[tool.*]` block
described in `pyproject-strict.md`; it is the source of the generated config.
`new-script.ts` writes PEP 723 metadata and the usage block described in
`one-liners.md`.

| Need | Load |
|---|---|
| Strict project config | `pyproject-strict.md` |
| Data modeling | `data-modeling.md` |
| Error handling | `error-handling.md` |
| AnyIO patterns | `async-anyio.md` |
| Polars / DuckDB | `data-processing.md` |
| FastAPI + SQLAlchemy | `fastapi-stack.md` |
| HTTP clients | `httpx2-optimization.md` |
| Raw JSON hot paths | `orjson-stack.md` |
| PEP 723 scripts | `one-liners.md` |
| PydanticAI agents | `pydantic-ai.md` |
| Textual TUI | `textual-tui.md` |

Run `../../scripts/python/check-no-excuse-rules.py` after editing Python
examples.
