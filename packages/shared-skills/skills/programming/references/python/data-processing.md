# Data Processing: Polars + DuckDB

Use Polars, DuckDB, and NumPy. Do not use pandas. Load the `data-scientist`
skill for engine selection and measurements on real data.

| Operation | Use |
|---|---|
| Direct `.csv`, `.parquet`, `.json` query | DuckDB |
| Filter, sort, window, reshape, strings | Polars |
| Multi-table or heavy out-of-core joins | DuckDB |
| Larger than RAM | Polars streaming or DuckDB out-of-core |
| Mixed pipeline | DuckDB + Polars through Arrow |

```python
import duckdb
import numpy as np
import polars as pl

result = duckdb.sql("""
    SELECT category, SUM(amount) AS total
    FROM 'data.parquet'
    GROUP BY category
    ORDER BY total DESC
""").pl()
```

DuckDB's `.pl()` conversion requires `pyarrow`; include it with the data
dependencies. `.df()` produces pandas and is not part of this stack.

```python
result = (
    pl.scan_csv("large.csv")
    .filter(pl.col("active"))
    .group_by("category")
    .agg(pl.len().alias("count"))
    .collect(engine="streaming")
)
```

Prefer `scan_*` and lazy pipelines for files. Use `schema_overrides` or
explicit `.cast()` rather than implicit coercion. Polars ships inline types;
there is no `polars-stubs` package to install.

| pandas | Polars |
|---|---|
| `df.iloc[5]` | `df.row(5)` (tuple) |
| named row | `df.row(5, named=True)` (dict) |
| `df.loc[df["x"] > 5]` | `df.filter(pl.col("x") > 5)` |
| `df["x"].apply(fn)` | native expressions or `map_elements(fn)` |
| `df.merge(...)` | `df.join(other, on="key")` |
| `df.groupby(...).agg(...)` | `df.group_by(...).agg(...)` |
| `df.to_dict("records")` | `df.to_dicts()` |
