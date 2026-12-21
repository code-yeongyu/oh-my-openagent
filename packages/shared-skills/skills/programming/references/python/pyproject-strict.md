# Strict `pyproject.toml`

Use this `[tool.*]` configuration when a project has no existing strict setup.
`new-project.ts` writes the same block after `uv init`; keep the generated file
as the source when adapting the scaffold.

```toml
[project]
name = "myproject"
version = "0.1.0"
description = "..."
readme = "README.md"
requires-python = ">=3.14"
dependencies = []

[dependency-groups]
dev = [
    "basedpyright>=1.40",
    "ruff>=0.17",
    "pytest>=9.2",
    "pytest-cov>=7",
]

[tool.basedpyright]
typeCheckingMode = "all"
pythonVersion = "3.14"
pythonPlatform = "All"
include = ["src", "tests"]
exclude = ["**/__pycache__", "**/.venv", "**/build", "**/dist"]
reportUnusedCallResult = "warning"
reportUnnecessaryTypeIgnoreComment = "error"
reportUnusedVariable = "error"
reportMissingParameterType = "error"
reportPrivateUsage = "error"

[tool.ruff]
target-version = "py314"
line-length = 88
src = ["src", "tests"]

[tool.ruff.lint]
select = ["ALL"]
ignore = [
    "COM812",
    "D203",
    "D213",
    "CPY001",
    "FBT001",
    "FBT002",
    "TD002",
    "TD003",
    "FIX002",
]
fixable = ["ALL"]
unfixable = []

[tool.ruff.lint.per-file-ignores]
"tests/**/*.py" = ["S101", "ARG", "PLR2004", "SLF001", "D"]
"scripts/**/*.py" = ["T201", "INP001"]

[tool.ruff.lint.pydocstyle]
convention = "google"

[tool.ruff.lint.flake8-bugbear]
extend-immutable-calls = [
    "typer.Argument",
    "typer.Option",
    "fastapi.Depends",
    "fastapi.Query",
    "fastapi.Path",
    "fastapi.Body",
    "fastapi.Header",
    "fastapi.Cookie",
    "fastapi.File",
    "fastapi.Form",
]

[tool.ruff.format]
quote-style = "double"
indent-style = "space"
docstring-code-format = true
docstring-code-line-length = "dynamic"

[tool.pytest]
minversion = "9.0"
strict = true
testpaths = ["tests"]
addopts = ["-ra"]
filterwarnings = ["error"]

[tool.coverage.run]
source = ["src"]
branch = true

[tool.coverage.report]
exclude_lines = [
    "pragma: no cover",
    "if TYPE_CHECKING:",
    "if typing.TYPE_CHECKING:",
    "raise NotImplementedError",
    "@(abc\\.)?abstractmethod",
]
```

`typeCheckingMode = "all"` already enables the strict diagnostic set. The
explicit `reportMissingParameterType` line documents the parameter contract;
ruff `ANN` enforces return annotations. Do not add `reportMissingReturnType`:
basedpyright 1.40.2 rejects that setting.

`COM812` is the only formatter conflict in the baseline. `ANN101` and `ANN102`
were removed from ruff and must not appear in `ignore`.

The pytest table uses pytest 9's native `[tool.pytest]` configuration:
`strict = true` enables strict markers and strict config, while `anyio_mode =
"auto"` can be added when the project wants every async test under AnyIO.

Run the gate with:

```bash
uv run basedpyright
uv run ruff check
uv run ruff format --check
uv run pytest
```
