# FastAPI + SQLAlchemy 2.x async + Postgres + Pydantic v2

Use this stack for typed async web APIs:

```bash
uv add fastapi 'sqlalchemy[asyncio]>=2.0' asyncpg 'pydantic[email]>=2' \
  pydantic-settings 'uvicorn[standard]'
uv add --dev httpx pytest alembic testcontainers
```

Declare a return type or `response_model` on every route; FastAPI serializes
through pydantic-core. Do not set `default_response_class`.

## Configuration

```python
from functools import lru_cache

from pydantic import Field, PostgresDsn
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", env_prefix="MYAPI_")

    database_url: PostgresDsn
    debug: bool = False
    cors_origins: list[str] = Field(default_factory=list)


@lru_cache
def get_settings() -> Settings:
    return Settings()
```

For tests, construct with `Settings(_env_file=".env")` or pass an isolated
environment.

## Database and models

```python
from collections.abc import AsyncIterator
from typing import Annotated

from fastapi import Depends
from sqlalchemy.ext.asyncio import (
    AsyncEngine, AsyncSession, async_sessionmaker, create_async_engine,
)

engine: AsyncEngine = create_async_engine(
    str(get_settings().database_url),
    echo=get_settings().debug,
    pool_pre_ping=True,
)
session_factory = async_sessionmaker(engine, expire_on_commit=False)


async def get_session() -> AsyncIterator[AsyncSession]:
    async with session_factory() as session:
        yield session


SessionDep = Annotated[AsyncSession, Depends(get_session)]
```

`expire_on_commit=False` prevents relationship or attribute access from causing
an implicit async refresh after commit. Use `Mapped[]` SQLAlchemy models and
separate `*Create` and `*Read` Pydantic models; never expose an ORM model as the
API contract.

```python
from datetime import datetime
from pydantic import BaseModel, ConfigDict, EmailStr


class UserCreate(BaseModel):
    email: EmailStr
    name: str


class UserRead(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    email: EmailStr
    name: str
    created_at: datetime
```

Use `DateTime(timezone=True)` for timestamp columns. In routers, execute
`select()` through `AsyncSession`, `await session.commit()`, refresh generated
fields, and return the ORM object through the response model. Convert scalar
collections with `list(result.scalars().all())`.

## Migrations and tests

```bash
uv run alembic init -t async migrations
uv run alembic revision --autogenerate -m "create users"
uv run alembic upgrade head
```

Set Alembic's `target_metadata = Base.metadata` and configure its URL from the
same settings object. Use `httpx.ASGITransport` with `AsyncClient` for in-process
tests. Use a Postgres container for database tests; SQLite diverges on Postgres
types such as JSONB, arrays, and `tsvector`.
