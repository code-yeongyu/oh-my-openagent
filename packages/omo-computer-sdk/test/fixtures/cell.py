"""The cells of cells.ts for the Python kernel. stdio carries the source it installs and its calls."""

import contextlib
import io
import json
import re
import sys

# Windows would read the calls' UTF-8 in its own code page.
sys.stdin.reconfigure(encoding="utf-8")


def binding(name, input):
    print(json.dumps({"input": input}), file=sys.__stdout__, flush=True)
    return json.loads(sys.stdin.readline())


def display(image):
    print(json.dumps({"shown": image}), file=sys.__stdout__, flush=True)


scope = {"tool": {"__eval_binding__": binding}, "display": display}
exec(json.loads(sys.stdin.readline()), scope)
computer = scope["computer"]

FIELDS = ["code", "reason", "step", "reports", "auditIds", "disposition", "observation", "candidates"]


def failed(call):
    try:
        call()
    except computer.ComputerError as error:
        return {name: getattr(error, name) for name in FIELDS}
    raise AssertionError("a refused call returned a value")


def typed(text):
    return {"action": "type", "text": text}


def stopped():
    window = computer.window("101")
    click = {"action": "click", "x": 10, "y": 10}
    outcome = [
        failed(lambda: window.batch([typed("one"), click, typed("three"), click])),
        failed(lambda: window.type("three")),
    ]
    window.observe()
    window.type("four")
    return outcome


def app():
    app = computer.getApp("Safari")
    again = computer.get_app("Safari")
    app.type("typed")
    names = ["id", "window", "reused", "launch", "observation", "tips"]
    fields = {name: getattr(app, name) for name in names}
    return [fields, again.id == app.id, failed(lambda: computer.getApp("Kiosk"))]


def choice():
    refused = failed(lambda: computer.getApp("Safari"))
    return [refused, computer.getApp("Safari", window="102").window["id"]]


def observed():
    window = computer.window("101")
    first = window.observe(settle={"quietMs": 50, "timeoutMs": 700})["value"]
    return [
        window.observe(since=first["generation"])["value"],
        window.observe(query="Italic")["value"],
    ]


def refs(window):
    tree = window.observe()["value"]["tree"]
    return lambda label: re.search(f'"{label}" \\[ref=([^\\]]+)', tree)[1]


def mixed():
    window = computer.window("101")
    at = refs(window)
    effects = []
    for send in [
        lambda: computer.ax.set_value(at("Amount"), "12"),
        lambda: computer.ax.perform_action(at("Save"), "press"),
        lambda: window.press_key("Return"),
    ]:
        report = send()["report"]
        effects.append([report["effect"], report["disposition"]["delivery"], report["evidence"]])
    return effects


def stopped_by(call):
    try:
        call()
    except computer.ComputerCellStopped as error:
        fields = {name: getattr(error, name) for name in ["code", "stop", "step", "report", "observation"]}
        return {**fields, "sent": len(error.reports)}
    raise AssertionError("a stopped cell returned a value")


def fourteen():
    bad = int(sys.argv[2])
    window = computer.window("101")
    amount = {"action": "set_value", "ref": refs(window)("Amount"), "value": "9"}
    steps = [amount if step == bad else typed(str(step)) for step in range(1, 15)]
    outcome = [stopped_by(lambda: window.batch(steps))]
    for step in range(bad + 1, 15):
        outcome.append(failed(lambda: window.type(str(step))))
    return outcome


def fourteenCalls():
    bad = int(sys.argv[2])
    window = computer.window("101")
    ref = refs(window)("Amount")
    outcome = []
    for step in range(1, 15):
        try:
            computer.ax.set_value(ref, "9") if step == bad else window.type(str(step))
            outcome.append("sent")
        except (computer.ComputerError, computer.ComputerCellStopped) as error:
            outcome.append(error.code)
    return outcome


def lost():
    window = computer.window("101")
    outcome = [
        failed(lambda: window.batch([typed("lost"), typed("tail")])),
        failed(lambda: window.type("again")),
    ]
    window.observe()
    window.type("after a look")
    return outcome


def strokes():
    window = computer.window("101")
    window.screenshot()
    start, end = {"x": 10, "y": 10}, {"x": 50, "y": 60}
    receipts = [
        window.scroll(10, 20, 0, 80),
        window.drag(start, end, button="right"),
        window.batch(
            [
                {"action": "scroll", "x": 10, "y": 20, "dx": -40, "dy": 0},
                {"action": "drag", "from": start, "to": end},
            ]
        ),
    ]
    return [receipt["reports"] for receipt in receipts]


def unaimed():
    window = computer.window("101")
    return [
        failed(lambda: window.scroll(10, 20, 0, 80)),
        failed(lambda: window.drag({"x": 10, "y": 10}, {"x": 50, "y": 60})),
    ]


def scrolled():
    window = computer.window("101")
    window.screenshot()
    return failed(lambda: window.scroll(10, 20, 0, 80))


def dragged():
    window = computer.window("101")
    window.screenshot()
    return [
        failed(lambda: window.drag({"x": 10, "y": 10}, {"x": 50, "y": 60})),
        failed(lambda: window.type("next")),
    ]


def pictured():
    window = computer.window("101")
    shot = window.screenshot()
    window.click(200, 150)
    return [shot, window.batch([{"action": "screenshot"}, {**typed("typed"), "include_screenshot": True}])]


def secondDisplay():
    return computer.window("display:2").screenshot()["value"]


def unshown():
    window = computer.window("101")
    code = failed(lambda: window.screenshot())["code"]
    receipt = window.batch([{**typed("typed"), "include_screenshot": True}])
    return [code, len(receipt["reports"]), receipt["pictureFailure"]["code"]]


def waited():
    window = computer.window("101")
    window.type("search")
    value = window.observe(settle={"quietMs": 300, "timeoutMs": 5000})["value"]
    return [value["settle"], value["generation"]]


def source():
    printed = io.StringIO()
    with contextlib.redirect_stdout(printed):
        exec(sys.argv[2], {"computer": computer})
    return printed.getvalue()


def waited():
    window = computer.window("101")
    window.type("search")
    value = window.observe(settle={"quietMs": 300, "timeoutMs": 5000})["value"]
    return [value["settle"], value["generation"]]


def cancelledInput():
    return failed(lambda: computer.window("101").batch([typed("first"), typed("second")]))


def cancelledApp():
    return failed(lambda: computer.getApp("Safari"))


print(json.dumps({"outcome": globals()[sys.argv[1]]()}), flush=True)
