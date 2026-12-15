"""Bind these helpers to the existing Python eval kernel's tool bridge."""

from collections.abc import Mapping, Sequence
from typing import Generic, Literal, Protocol, TypeVar

Result = TypeVar("Result")
Result_co = TypeVar("Result_co", covariant=True)
Button = Literal["left", "middle", "right"]
Action = Mapping[str, str | float | bool]
Step = Mapping[str, str | list[str | float]]


class Bridge(Protocol[Result_co]):
    def computer(self, data: Mapping[str, str | list[Step]]) -> Result_co: ...

    def computer_actions(
        self, data: Mapping[str, str | Sequence[Action]]
    ) -> Result_co: ...


class _Target(Generic[Result]):
    def __init__(self, tool: Bridge[Result], window_id: str | None = None) -> None:
        self._tool: Bridge[Result] = tool
        self._window_id: str | None = window_id

    def _call(self, method: str, *args: str | float) -> Result:
        chain: list[Step] = []
        if self._window_id is None:
            chain.append({"method": method, "args": ["desktop", *args]})
        else:
            chain.append({"method": "window", "args": [self._window_id]})
            chain.append({"method": method, "args": list(args)})
        return self._tool.computer({"action": "call", "chain": chain})

    def screenshot(self) -> Result:
        return self._call("screenshot")

    def observe(self) -> Result:
        return self._call("observe")

    def click(self, x: float, y: float, button: Button = "left") -> Result:
        return self._call("click", x, y, button)

    def double_click(self, x: float, y: float, button: Button = "left") -> Result:
        return self._call("doubleClick", x, y, button)

    def type(self, text: str) -> Result:
        return self._call("type", text)

    def batch(self, actions: Sequence[Action]) -> Result:
        target = "desktop" if self._window_id is None else self._window_id
        return self._tool.computer_actions(
            {"action": "batch", "target": target, "actions": actions}
        )


class _Accessibility(Generic[Result]):
    def __init__(self, tool: Bridge[Result]) -> None:
        self._tool: Bridge[Result] = tool

    def _read(self, method: str, ref: str) -> Result:
        return self._tool.computer(
            {"action": "call", "chain": [{"method": method, "args": [ref]}]}
        )

    def node(self, ref: str) -> Result:
        return self._read("ax.node", ref)

    def children(self, ref: str) -> Result:
        return self._read("ax.children", ref)

    def drill(self, ref: str) -> Result:
        return self._read("ax.drill", ref)


class Computer(_Target[Result]):
    """The computer global for a single eval bridge."""

    def window(self, window_id: str) -> _Target[Result]:
        if not window_id or not window_id.strip():
            raise TypeError("Expected window ID")
        return _Target(self._tool, window_id)

    @property
    def ax(self) -> _Accessibility[Result]:
        return _Accessibility(self._tool)

    def capabilities(self) -> Result:
        return self._tool.computer(
            {"action": "call", "chain": [{"method": "capabilities"}]}
        )

    def displays(self) -> Result:
        return self._tool.computer(
            {"action": "call", "chain": [{"method": "displays"}]}
        )
