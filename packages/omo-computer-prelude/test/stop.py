import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
from computer import Computer, ComputerCellStopped

stopped = json.load(sys.stdin)
calls = []


class ControlRequired(Exception):
    reason = "needs_observe"


class Bridge:
    def computer_actions(self, data):
        calls.append(len(data["actions"]))
        return stopped

    def computer(self, data):
        method = data["chain"][-1]["method"]
        calls.append(method)
        if method == "type":
            raise ControlRequired()
        if method == "observe":
            return {"stop": None, "value": stopped["observation"]}
        return {"stop": {"step": 1, "effect": "partial"}}


computer = Computer(Bridge())
try:
    computer.batch([{"action": "type", "text": "hi"}] * 4)
except ComputerCellStopped as error:
    assert error.step == 2 and error.stop == stopped["stop"]
    assert error.report == stopped["report"] and error.observation == stopped["observation"]
    assert error.auditIds == stopped["auditIds"]
else:
    raise AssertionError("stopped batch returned a value")
try:
    computer.type("third")
except ControlRequired as error:
    assert error.reason == "needs_observe"
else:
    raise AssertionError("host refusal swallowed")
assert computer.observe()["value"] == stopped["observation"]
try:
    computer.window("101").click(1, 2)
except ComputerCellStopped as error:
    assert error.step == 1 and error.report is None and error.observation is None
else:
    raise AssertionError("stopped call returned a value")
assert calls == [4, "type", "observe", "click"]

for generation, expected in [(7, {"generation": 7}), (True, None), (-1, None), (2**53, None)]:
    stopped["observation"] = {"generation": generation, "selectedText": "private selection"}
    try:
        computer.batch([{"action": "screenshot"}])
    except ComputerCellStopped as error:
        assert error.observation == expected
    else:
        raise AssertionError("stopped batch returned a value")
