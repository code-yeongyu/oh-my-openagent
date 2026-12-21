# Error Handling

Use typed exceptions for failures that cross several layers and typed unions
when a nearby caller must handle expected outcomes.

## Typed exceptions

Exceptions are mutable by necessity: Python assigns traceback and notes after
construction. Do not freeze them.

```python
from dataclasses import dataclass
from typing import NewType

UserId = NewType("UserId", int)


@dataclass(slots=True)  # noqa: MUTABLE_OK
class UserNotFoundError(Exception):
    user_id: UserId

    def __str__(self) -> str:
        return f"user {self.user_id} not found"
```

`__str__` is required because a dataclass replaces `Exception.__init__` and
otherwise `str(error)` is empty. Define shallow, specific hierarchies with
typed fields. Avoid bare `ValueError("...")`; Pydantic field validators may
raise `ValueError` so the framework can attach field errors.

## Expected outcomes

```python
from dataclasses import dataclass
from typing import assert_never, NewType

UserId = NewType("UserId", int)


@dataclass(frozen=True, slots=True)
class User:
    id: UserId
    name: str


@dataclass(frozen=True, slots=True)
class UserNotFound:
    id: UserId


type GetUserResult = User | UserNotFound


def describe(result: GetUserResult) -> str:
    match result:
        case User(name=name):
            return f"Found: {name}"
        case UserNotFound(id=user_id):
            return f"No user with id {user_id}"
        case unreachable:
            assert_never(unreachable)
```

## Resources

Use `with` or `async with` for anything that closes, shuts down, disconnects,
or releases. The canonical HTTP client is `httpx2`:

```python
import httpx


async def fetch_users() -> list[User]:
    async with httpx.AsyncClient() as client:
        response = await client.get("https://api.example.com/users")
        response.raise_for_status()
        return [User(**row) for row in response.json()]
```

For custom resources, use `contextmanager`, `asynccontextmanager`, `ExitStack`,
or `AsyncExitStack` so cleanup is guaranteed in reverse order.
