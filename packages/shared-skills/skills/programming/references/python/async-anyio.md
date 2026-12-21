# AnyIO 4.16

Use AnyIO for backend-agnostic async code. Task groups own child lifetimes,
propagate failures, and wait for cleanup.

## Cheat sheet

| asyncio | AnyIO |
|---|---|
| `asyncio.gather(a(), b())` | `anyio.gather(a(), b())`; for typed task handles use `tg.create_task(coro)` |
| `asyncio.create_task(coro)` | `tg.start_soon(func, *args)` or `tg.create_task(coro)` |
| `asyncio.sleep(n)` | `anyio.sleep(n)` |
| `asyncio.wait_for(coro, timeout)` | `with anyio.fail_after(timeout): await coro` |
| `asyncio.Event()` | `anyio.Event()` |
| `asyncio.Lock()` | `anyio.Lock()` |
| `asyncio.Semaphore(n)` | `anyio.Semaphore(n)` |
| `asyncio.Queue(maxsize=N)` | `anyio.create_memory_object_stream[T](max_buffer_size=N)` |
| `asyncio.to_thread(fn, *args)` | `anyio.to_thread.run_sync(fn, *args)` |
| `asyncio.shield(coro)` | `CancelScope(shield=True)` |
| `asyncio.timeout(delay)` | `fail_after(delay)` |
| `asyncio.CancelledError` | `anyio.get_cancelled_exc_class()` |

`start_soon` takes a coroutine function and arguments. `create_task` takes a
coroutine object and returns a `TaskHandle[T]` whose result can be awaited.
`anyio.gather` and `anyio.as_completed` are available in AnyIO 4.16.

## Cancellation and cleanup

AnyIO uses level cancellation: every yield point in an effectively cancelled
scope can raise cancellation. Catch the backend's cancellation class only to
clean up, then re-raise it.

```python
import anyio


async def worker() -> None:
    try:
        await anyio.sleep_forever()
    finally:
        with anyio.move_on_after(10, shield=True):
            await close_resource()


async def main() -> None:
    async with anyio.create_task_group() as tg:
        tg.start_soon(worker)
        await anyio.sleep(1)
        tg.cancel_scope.cancel()


anyio.run(main)
```

Use `fail_after` when timeout is an error and `move_on_after` when the block
may stop silently. Put the timeout around the task group so it covers the
children:

```python
async def fetch(url: str) -> bytes:
    await anyio.sleep(0.5)
    return b"data"


async def fetch_all(urls: list[str]) -> None:
    with anyio.move_on_after(0.2):
        async with anyio.create_task_group() as tg:
            for url in urls:
                tg.start_soon(fetch, url)
```

## Streams and backends

```python
from anyio.streams.memory import MemoryObjectReceiveStream


async def consumer(stream: MemoryObjectReceiveStream[int]) -> None:
    async with stream:
        async for item in stream:
            print(item)


send, receive = anyio.create_memory_object_stream[int](max_buffer_size=10)
```

Close every stream end or clone; the receive loop ends only after all send
clones close. `anyio.run(main)` defaults to asyncio; `backend="trio"` selects
Trio. Libraries should use AnyIO APIs and let the application choose.

Asyncio-only libraries work only under AnyIO's asyncio backend. Prefer an
AnyIO facade for signal handlers, custom protocols, and direct loop access.
