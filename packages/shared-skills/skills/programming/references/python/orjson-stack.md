# orjson: Raw JSON Hot Paths

Use the standard library for ordinary JSON. Use Pydantic's
`model_dump_json()` for Pydantic models. Use `orjson` when a measured hot path
serializes raw dicts, lists, dataclasses, NumPy values, or mixed containers.

```toml
dependencies = ["orjson>=3.10"]
```

`orjson.dumps()` returns `bytes`, and `orjson.loads()` accepts bytes. It uses
`default=` rather than `cls=`:

```python
import orjson

raw = orjson.dumps(payload)
value = orjson.loads(raw)


def default(value: object) -> object:
    if isinstance(value, BaseModel):
        return value.model_dump()
    raise TypeError(f"unsupported JSON value: {type(value).__name__}")


raw = orjson.dumps(payload, default=default)
```

Useful opt-in flags include `OPT_SERIALIZE_NUMPY`, `OPT_SERIALIZE_DATACLASS`,
`OPT_NON_STR_KEYS`, `OPT_NAIVE_UTC`, and `OPT_UTC_Z`. Choose flags for the
payload contract; do not make every flag a global default. For large integers,
JSON clients may lose precision past 2**53, so send them as strings when that
is part of the API contract.

For FastAPI, declare response types and let FastAPI/Pydantic serialize them.
For SSE or NDJSON, use `StreamingResponse` and yield `orjson.dumps(row) + b"\n"`
per chunk. Do not make a deprecated response class the application's default.

`orjson` is a compiled extension: choose the standard library when portability,
custom indentation, or `json.JSONEncoder` compatibility matters.
