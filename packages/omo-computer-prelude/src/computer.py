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


_NOT_HELD = frozenset({"partial", "suspected_noop", "refused"})


def _stops(report: object) -> bool:
    if not isinstance(report, Mapping):
        return False
    effect = report.get("effect")
    disposition = report.get("disposition")
    return (isinstance(effect, str) and effect in _NOT_HELD) or (
        isinstance(disposition, Mapping)
        and disposition.get("delivery") == "delivery_uncertain"
    )


def _derived_stop(
    receipt: Mapping[str, object], report: Mapping[str, object]
) -> dict[str, object]:
    step = receipt.get("step")
    if not (isinstance(step, int) and not isinstance(step, bool)):
        reports = receipt.get("reports")
        if (
            isinstance(reports, Sequence)
            and not isinstance(reports, (str, bytes))
            and reports
        ):
            step = len(reports)
        else:
            step = 1
    return {"step": step, "effect": report.get("effect")}


class ComputerCellStopped(Exception):
    code = "COMPUTER_CELL_STOPPED"

    def __init__(self, receipt: Mapping[str, object]) -> None:
        super().__init__("Computer cell stopped")
        report = receipt.get("report")
        stop = receipt.get("stop")
        if stop is None and isinstance(report, Mapping) and _stops(report):
            stop = _derived_stop(receipt, report)
        self.stop = stop
        self.step = stop.get("step") if isinstance(stop, Mapping) else None
        self.report = report
        snapshot = receipt.get("observation")
        generation = snapshot.get("generation") if isinstance(snapshot, Mapping) else None
        self.observation = (
            {"generation": generation}
            if type(generation) is int and 0 <= generation < 2**53
            else None
        )
        self.toolCallId = receipt.get("toolCallId")
        self.reports = receipt.get("reports")
        self.auditIds = receipt.get("auditIds")


def _checked(receipt: Result) -> Result:
    if isinstance(receipt, Mapping):
        report = receipt.get("report")
        if receipt.get("stop") is not None or _stops(report):
            raise ComputerCellStopped(receipt)
    return receipt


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
        return _checked(self._tool.computer({"action": "call", "chain": chain}))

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
        receipt = self._tool.computer_actions(
            {"action": "batch", "target": target, "actions": actions}
        )
        return _checked(receipt)


class _Accessibility(Generic[Result]):
    def __init__(self, tool: Bridge[Result]) -> None:
        self._tool: Bridge[Result] = tool

    def _read(self, method: str, ref: str) -> Result:
        receipt = self._tool.computer(
            {"action": "call", "chain": [{"method": method, "args": [ref]}]}
        )
        return _checked(receipt)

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
        receipt = self._tool.computer(
            {"action": "call", "chain": [{"method": "capabilities"}]}
        )
        return _checked(receipt)

    def displays(self) -> Result:
        receipt = self._tool.computer(
            {"action": "call", "chain": [{"method": "displays"}]}
        )
        return _checked(receipt)
