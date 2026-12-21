# httpx2 Client Defaults

Use `httpx2` for new network code. Long-lived clients should use this factory;
one-shot scripts may use `httpx2.Client(timeout=...)` with an explicit timeout.
Redirects and retries change request semantics, so override them when the
endpoint requires different behavior.

## Install

```toml
dependencies = ["httpx2[http2,brotli,zstd]"]
```

The `http2`, `brotli`, and `zstd` extras provide the preferred protocol and
content decoders. Add `socks` only when a SOCKS proxy is required.

## Canonical factory

```python
import httpx2

LIMITS = httpx2.Limits(
    max_connections=200,
    max_keepalive_connections=40,
    keepalive_expiry=30.0,
)
TIMEOUT = httpx2.Timeout(connect=5.0, read=30.0, write=10.0, pool=10.0)


def create_async_client(
    *,
    base_url: str = "",
    http2: bool = True,
    retries: int = 3,
    limits: httpx2.Limits = LIMITS,
    timeout: httpx2.Timeout = TIMEOUT,
    headers: dict[str, str] | None = None,
    event_hooks: dict[str, list[httpx2.EventHook]] | None = None,
) -> httpx2.AsyncClient:
    transport = httpx2.AsyncHTTPTransport(
        http2=http2,
        retries=retries,
        limits=limits,
    )
    return httpx2.AsyncClient(
        transport=transport,
        timeout=timeout,
        base_url=base_url,
        headers=headers or {},
        event_hooks=event_hooks or {},
        follow_redirects=True,
    )
```

Use the same limits and timeout values with `HTTPTransport` and `Client` for
sync code. `httpcore2` uses AnyIO by default. Its sync and async backends set
`TCP_NODELAY`; do not add a redundant `socket_options` argument.

```python
async with create_async_client(base_url="https://api.example.com") as client:
    response = await client.get("/users")
    response.raise_for_status()
```

## Intentional overrides

| Scenario | Override |
|---|---|
| LLM streaming | `Timeout(connect=10.0, read=None, write=10.0, pool=10.0)` |
| Low-concurrency single host | lower `Limits` after measuring |
| Ephemeral requests | shorter `keepalive_expiry` |
| Unix socket | `AsyncHTTPTransport(uds="/path/to/socket")` |
| mTLS | pass an SSL context with `verify` |
| SOCKS proxy | install the `socks` extra and pass `proxy` |

Event hooks are the extension point for request timing and status logging. Keep
observability handlers typed and avoid putting credentials in logs.
