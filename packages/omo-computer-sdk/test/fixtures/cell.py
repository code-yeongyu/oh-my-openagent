"""One stopped cell through the Python prelude. stdio carries the kernel's tool bridge."""

import json
import sys

# Windows would read the calls' UTF-8 in its own code page.
sys.stdin.reconfigure(encoding="utf-8")
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "omo-computer-prelude/src"))
from computer import Computer


class ToolError(Exception):
    def __init__(self, fields):
        super().__init__(fields["code"])
        self.fields = fields


class Bridge:
    def _call(self, tool, data):
        print(json.dumps({"tool": tool, "data": data}), flush=True)
        reply = json.loads(sys.stdin.readline())
        if "error" in reply:
            raise ToolError(reply["error"])
        return reply["value"]

    def computer(self, data):
        return self._call("computer", data)

    def computer_actions(self, data):
        return self._call("computer_actions", data)


window = Computer(Bridge()).window("101")
click = {"action": "click", "x": 10, "y": 10}
outcome = []
for run in (
    lambda: window.batch([{"action": "type", "text": "one"}, click, {"action": "type", "text": "three"}, click]),
    lambda: window.type("three"),
):
    try:
        run()
    except ToolError as error:
        outcome.append(error.fields)
    else:
        raise AssertionError("a refused cell returned a value")
window.observe()
window.type("four")
print(json.dumps({"outcome": outcome}), flush=True)
