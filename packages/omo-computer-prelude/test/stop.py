import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
from computer import Computer, ComputerCellStopped

stopped = json.load(sys.stdin)
calls = []


class ControlRequired(Exception):
    reason = "needs_observe"


def send(data):
    if data["action"] == "batch":
        calls.append(len(data["actions"]))
        return stopped
    method = data["chain"][-1]["method"]
    calls.append(method)
    if method == "type":
        raise ControlRequired()
    if method == "observe":
        return {"stop": None, "value": stopped["observation"]}
    return {"stop": {"step": 1, "effect": "partial"}}


def no_picture(image):
    raise AssertionError(f"shown: {image}")


computer = Computer(send, no_picture)
try:
    computer.batch([{"action": "type", "text": "hi"}] * 4)
except ComputerCellStopped as error:
    assert error.step == 2 and error.stop == stopped["stop"]
    assert error.report == stopped["report"] and error.observation == stopped["observation"]
    assert error.auditIds == stopped["auditIds"]
    assert error.unreleased == stopped["unreleased"]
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
for window in (7, None, "", " "):
    try:
        computer.window(window)
    except TypeError as error:
        assert str(error) == "Expected window ID"
    else:
        raise AssertionError(f"accepted as a window: {window!r}")

for generation, expected in [(7, {"generation": 7}), (True, None), (-1, None), (2**53, None)]:
    stopped["observation"] = {"generation": generation, "selectedText": "private selection"}
    try:
        computer.batch([{"action": "screenshot"}])
    except ComputerCellStopped as error:
        assert error.observation == expected
    else:
        raise AssertionError("stopped batch returned a value")


def answering(receipt):
    return lambda data: receipt


failed = {"failure": {"code": "InvalidTarget"}, "unreleased": stopped["unreleased"]}
try:
    Computer(answering(failed), no_picture).type("next")
except Computer.ComputerError as error:
    assert error.code == "InvalidTarget" and error.unreleased == stopped["unreleased"]
else:
    raise AssertionError("failed call returned a value")

ordinary = {
    "stop": None,
    "report": {
        "effect": "unverifiable",
        "disposition": {"delivery": "delivered_unverified", "retry": "unsafe"},
    },
    "observation": {"generation": 7},
    "value": [{"generation": 4, "readAfterStep": 2}],
}
assert Computer(answering(ordinary), no_picture).type("ok") == ordinary
assert Computer(answering(ordinary), no_picture).batch([{"action": "screenshot"}]) == ordinary
