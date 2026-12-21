# One-Liner Scripts: PEP 723 + uv

Every saved Python script carries inline metadata and a usage block. `uv run`
materializes its environment from that block; do not add a requirements file or
manual virtualenv setup.

## Canonical template

```python
#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.14"
# dependencies = [
#     "httpx2[http2,brotli,zstd]",
#     "rich",
# ]
# ///

# How to run:
#   uv run my_script.py [ARGS]
#   chmod +x my_script.py && ./my_script.py

import httpx2
from rich import print as rprint


def main() -> None:
    with httpx2.Client(http2=True, follow_redirects=True, timeout=10.0) as client:
        response = client.get("https://api.github.com")
        response.raise_for_status()
        rprint(response.json())


if __name__ == "__main__":
    main()
```

Python 3.14 makes annotations lazy; do not add
`from __future__ import annotations` to new scripts.

Scaffold with:

```bash
bun run ../../scripts/python/new-script.ts my_tool
bun run ../../scripts/python/new-script.ts my_tool --output ./scripts/my_tool.py
bun run ../../scripts/python/new-script.ts my_tool --deps polars --deps pyarrow --deps rich
```

For a terminal one-shot, `uv run --with PKG --with OTHER python -c '...'` is
also valid. Add `pyarrow` to DuckDB/Polars dependencies when using `.pl()`.
The dependency sets are:

| Use case | Dependencies |
|---|---|
| API client | `httpx2[http2,brotli,zstd]` |
| Data processing | `polars`, `duckdb`, `pyarrow` |
| CLI | `typer`, `rich` |
| Scraping | `httpx2[http2,brotli,zstd]`, `selectolax` |
| File watcher | `watchfiles` |
| AI / LLM | `pydantic-ai`, `httpx2[http2,brotli,zstd]` |

For long-lived network clients, load `httpx2-optimization.md`; a one-shot
script can use an explicit timeout without the full factory.
