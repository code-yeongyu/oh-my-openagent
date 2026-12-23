"""Bind these helpers to the existing Python eval kernel's tool bridge."""

import json
from collections.abc import Callable, Mapping, Sequence
from typing import Any, Generic, Literal, TypeVar

Result = TypeVar("Result")
Button = Literal["left", "middle", "right"]
# A pixel of the window's latest screenshot: {"x": 10, "y": 20}.
Point = Mapping[str, float]
Action = Mapping[str, str | float | bool | Point]
Argument = str | float | Mapping[str, object]
Step = Mapping[str, str | Sequence[Argument]]
Request = Mapping[str, str | Sequence[Step] | Sequence[Action]]
# The host's one entry. It owns the call ID and the receipt.
Send = Callable[[Request], Result]
# The kernel's display, which puts an image in front of the model.
Show = Callable[[Result], None]


_NOT_HELD = frozenset({"partial", "suspected_noop", "refused"})


def _stops(report: object) -> bool:
    if not isinstance(report, Mapping):
        return False
    effect = report.get("effect")
    disposition = report.get("disposition")
    return (isinstance(effect, str) and effect in _NOT_HELD) or (
        isinstance(disposition, Mapping)
        and disposition.get("delivery") in ("delivery_uncertain", "unknown")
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


def _freshness(snapshot: object) -> dict[str, int] | None:
    """Error receipts carry freshness, not screen contents."""
    generation = snapshot.get("generation") if isinstance(snapshot, Mapping) else None
    if type(generation) is int and 0 <= generation < 2**53:
        return {"generation": generation}
    return None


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
        self.observation = _freshness(receipt.get("observation"))
        self.toolCallId = receipt.get("toolCallId")
        self.reports = receipt.get("reports")
        self.auditIds = receipt.get("auditIds")
        # The apps the engine did not take back: their windows stay reserved for a few seconds.
        self.unreleased = receipt.get("unreleased")


def _failure_text(fields: Mapping[str, object]) -> str:
    """An error that no cell catches reaches the model as this text alone."""
    code, reason, message = fields.get("code"), fields.get("reason"), fields.get("message")
    why = str(code) if reason is None else f"{code} ({reason})"
    text = why if message is None else f"{why}: {message}"
    candidates = fields.get("candidates")
    if not isinstance(candidates, list) or not candidates:
        return text
    fits = []
    for one in candidates:
        name = one.get("title", one.get("name", ""))
        fits.append(f"{one.get('id', one.get('appKey'))} {json.dumps(name, ensure_ascii=False)}")
    return f"{text}. It fits {', '.join(fits)}. Name one of them."


class ComputerError(Exception):
    """A call that did not do what it was asked, with the receipt of what it did before it ended."""

    def __init__(self, receipt: Mapping[str, object], failure: Mapping[str, object]) -> None:
        fields = {**receipt, **failure}
        super().__init__(_failure_text(fields))
        self.code = fields.get("code")
        self.reason = fields.get("reason")
        self.step = fields.get("step")
        self.report = fields.get("report")
        self.reports = fields.get("reports")
        self.auditIds = fields.get("auditIds")
        self.disposition = fields.get("disposition")
        # How far an input got before it was stopped, as {"count", "of"}.
        self.delivered = fields.get("delivered")
        self.observation = _freshness(fields.get("observation"))
        # The windows or apps an ambiguous name fits. Name one of them.
        self.candidates = fields.get("candidates")
        # The apps the engine did not take back: their windows stay reserved for a few seconds.
        self.unreleased = fields.get("unreleased")
        self.toolCallId = fields.get("toolCallId")


def _checked(receipt: Result) -> Result:
    if isinstance(receipt, Mapping):
        failure = receipt.get("failure")
        if receipt.get("stop") is None and isinstance(failure, Mapping):
            raise ComputerError(receipt, failure)
        report = receipt.get("report")
        if receipt.get("stop") is not None or _stops(report):
            raise ComputerCellStopped(receipt)
    return receipt


class _Target(Generic[Result]):
    def __init__(
        self, send: Send[Result], show: Show[Result], window_id: str | None = None
    ) -> None:
        self._send: Send[Result] = send
        self._show: Show[Result] = show
        self._window_id: str | None = window_id

    def _call(self, method: str, *args: Argument) -> Result:
        chain: list[Step] = []
        if self._window_id is None:
            chain.append({"method": method, "args": ["desktop", *args]})
        else:
            chain.append({"method": "window", "args": [self._window_id]})
            chain.append({"method": method, "args": list(args)})
        return _checked(self._send({"action": "call", "chain": chain}))

    def _shown(self, receipt: Result) -> Result:
        """An answer is an image or data, never both, so the picture is a call of its own."""
        picture = receipt.get("picture") if isinstance(receipt, Mapping) else None
        if isinstance(picture, Mapping):
            request = {"action": "picture", "frameId": picture["frameId"]}
            self._show(_checked(self._send(request)))
        return receipt

    def screenshot(self) -> Result:
        """Shows you the frame. The receipt has its size and id; clicks take its pixels."""
        return self._shown(self._call("screenshot"))

    def observe(
        self,
        since: int | None = None,
        query: str | None = None,
        settle: Mapping[str, int] | None = None,
    ) -> Result:
        """`since`: the generation of an observation you still have, for a diff. `query`: only
        what matches, with its ancestors. `settle`: {"quietMs", "timeoutMs"} to wait first."""
        given = {"since": since, "query": query, "settle": settle}
        options = {name: value for name, value in given.items() if value is not None}
        return self._call("observe", *([options] if options else []))

    def click(self, x: float, y: float, button: Button = "left") -> Result:
        return self._call("click", x, y, button)

    def double_click(self, x: float, y: float, button: Button = "left") -> Result:
        return self._call("doubleClick", x, y, button)

    def scroll(self, x: float, y: float, dx: float, dy: float) -> Result:
        """Pixels, positive right and down, over a point of the window. A wheel notch is 40."""
        return self._call("scroll", x, y, dx, dy)

    def drag(self, start: Point, end: Point, button: Button = "left") -> Result:
        """One press from `start` to `end`. The engine releases the button however the call ends."""
        return self._call("drag", start, end, button)

    def type(self, text: str) -> Result:
        return self._call("type", text)

    def press_key(self, chord: str) -> Result:
        """Keys like "Return" or "cmd+l", to the window's focus. Return in an address field waits
        for its page."""
        return self._call("pressKey", chord)

    def batch(self, actions: Sequence[Action]) -> Result:
        """Shows you its last frame, when it takes any."""
        target = "desktop" if self._window_id is None else self._window_id
        receipt = _checked(
            self._send({"action": "batch", "target": target, "actions": actions})
        )
        try:
            return self._shown(receipt)
        except Exception as error:
            # The input is sent. A picture that fails must not cost the caller the receipt of it.
            failure = {"code": getattr(error, "code", None), "message": str(error)}
            return {**receipt, "pictureFailure": failure}


class _Accessibility(Generic[Result]):
    def __init__(self, send: Send[Result]) -> None:
        self._send: Send[Result] = send

    def _call(self, method: str, *args: str) -> Result:
        return _checked(
            self._send({"action": "call", "chain": [{"method": method, "args": args}]})
        )

    def node(self, ref: str) -> Result:
        return self._call("ax.node", ref)

    def children(self, ref: str) -> Result:
        return self._call("ax.children", ref)

    def drill(self, ref: str) -> Result:
        return self._call("ax.drill", ref)

    def perform_action(self, ref: str, name: str) -> Result:
        """One of the element's own actions, as `node(ref)` lists them."""
        return self._call("ax.perform", ref, name)

    def set_value(self, ref: str, value: str) -> Result:
        """The report's evidence says what the element shows afterwards; another value stops the
        cell."""
        return self._call("ax.setValue", ref, value)


class App(_Target[Result]):
    """An app window for this turn: its handle, first state and advice, with the window helpers."""

    def __init__(self, send: Send[Result], show: Show[Result], receipt: Result) -> None:
        value = receipt.get("value") if isinstance(receipt, Mapping) else None
        if not isinstance(value, Mapping) or not isinstance(value.get("id"), str):
            raise TypeError("getApp returned no app")
        super().__init__(send, show, value["id"])
        self.receipt: Result = receipt
        self.id: str = value["id"]
        self.window: Any = value.get("window")
        self.reused: Any = value.get("reused")
        self.launch: Any = value.get("launch")
        self.observation: Any = value.get("observation")
        self.tips: Any = value.get("tips")


class Computer(_Target[Result]):
    """The computer global for a single eval bridge."""

    ComputerCellStopped = ComputerCellStopped
    ComputerError = ComputerError

    def get_app(self, name: str, window: str | None = None) -> App[Result]:
        """The app with this exact name or app key. It is opened in the background when it has no
        window. The handle lasts for this turn."""
        args: list[Argument] = [name] if window is None else [name, {"window": window}]
        receipt = self._send(
            {"action": "call", "chain": [{"method": "getApp", "args": args}]}
        )
        return App(self._send, self._show, _checked(receipt))

    # The spelling the JavaScript kernel uses works here too.
    getApp = get_app

    def window(self, window_id: str) -> _Target[Result]:
        if not window_id or not window_id.strip():
            raise TypeError("Expected window ID")
        return _Target(self._send, self._show, window_id)

    @property
    def ax(self) -> _Accessibility[Result]:
        return _Accessibility(self._send)

    def capabilities(self) -> Result:
        return _checked(self._send({"action": "call", "chain": [{"method": "capabilities"}]}))

    def diagnose(self) -> Result:
        """What computer use lacks here, and what the user does about each of the `problems`. It asks
        and changes nothing."""
        return _checked(self._send({"action": "diagnose"}))

    def displays(self) -> Result:
        return _checked(self._send({"action": "call", "chain": [{"method": "displays"}]}))
