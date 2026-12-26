"""The cells of cells.ts for the Python kernel. stdio carries the source it installs and its calls."""

import json
import sys

# Windows would read the calls' UTF-8 in its own code page.
sys.stdin.reconfigure(encoding="utf-8")


def binding(name, input):
    print(json.dumps({"input": input}), flush=True)
    return json.loads(sys.stdin.readline())


scope = {"tool": {"__eval_binding__": binding}}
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


def cancelledInput():
    return failed(lambda: computer.window("101").batch([typed("first"), typed("second")]))


def cancelledApp():
    return failed(lambda: computer.getApp("Safari"))


print(json.dumps({"outcome": globals()[sys.argv[1]]()}), flush=True)
