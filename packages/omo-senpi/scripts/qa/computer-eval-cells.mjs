// The cells computer-eval-e2e.mjs runs in the real kernels. Each prints one line that starts with OUT.

export const FIRST = {
  js: `const app = await computer.getApp("Safari")
print("OUT " + JSON.stringify({ window: app.window.id, reused: app.reused, tree: app.observation.tree, tips: app.tips, audit: app.launch.auditIds.length }))`,
  py: `import json
app = computer.getApp("Safari")
print("OUT " + json.dumps({"window": app.window["id"], "reused": app.reused, "tree": app.observation["tree"], "tips": app.tips, "audit": len(app.launch["auditIds"])}))`,
}
export const READ = `const app = await computer.getApp("Notes")
globalThis.kept = { id: app.id, ref: /\\[ref=(s\\d+:e2)\\]/.exec(app.observation.tree)[1], generation: app.observation.generation }
print("OUT " + JSON.stringify(kept))`
// The kernel keeps its variables over a compaction, exactly like a model that still writes an old ref.
export const AGAIN = `const code = (call) => call.then(() => "worked", (error) => error.code)
const { value } = await computer.window("101").observe({ since: kept.generation })
print("OUT " + JSON.stringify({ tree: typeof value.tree, diff: typeof value.diff, fallback: value.diffFallback ?? null, oldRef: await code(computer.ax.node(kept.ref)), oldHandle: await code(computer.window(kept.id).observe()) }))`
// The text area takes a value; the Save button has none to set.
export const FOURTEEN = {
  js: `const app = await computer.getApp("Notes")
const lines = app.observation.tree.split("\\n")
const ref = (role) => /\\[ref=([^\\]]+)/.exec(lines.find((line) => line.includes("- " + role)))[1]
const outcome = []
for (let step = 1; step <= 14; step += 1) {
  const call = step === 1 ? computer.ax.setValue(ref("textarea"), "one") : step === 2 ? computer.ax.setValue(ref("button"), "two") : app.type(String(step))
  outcome.push(await call.then(({ report }) => report.effect, (error) => error.code))
}
print("OUT " + JSON.stringify(outcome))`,
  py: `import json, re
app = computer.getApp("Notes")
def ref(role):
    return re.search("- " + role + r"[^\\n]*?\\[ref=([^\\]]+)", app.observation["tree"])[1]
outcome = []
for step in range(1, 15):
    try:
        call = computer.ax.set_value(ref("textarea"), "one") if step == 1 else computer.ax.set_value(ref("button"), "two") if step == 2 else app.type(str(step))
        outcome.append(call["report"]["effect"])
    except (computer.ComputerError, computer.ComputerCellStopped) as error:
        outcome.append(error.code)
print("OUT " + json.dumps(outcome))`,
}
export const DIAGNOSE = {
  js: `const { value } = await computer.diagnose()
print("OUT " + JSON.stringify(value.problems.map(({ code }) => code)))`,
  py: `import json
print("OUT " + json.dumps([problem["code"] for problem in computer.diagnose()["value"]["problems"]]))`,
}
export const CANCEL = {
  js: `await computer.window("101").batch([{ action: "type", text: "held" }, { action: "type", text: "never" }])
print("OUT " + JSON.stringify({ returned: true }))`,
  py: `computer.window("101").batch([{"action": "type", "text": "held"}, {"action": "type", "text": "never"}])
print('OUT {"returned": true}')`,
}
export const PICTURE = {
  js: `const app = await computer.getApp("Notes")
const { value, picture } = await app.screenshot()
await app.scroll(10, 20, 0, 80)
await app.drag({ x: 10, y: 10 }, { x: 50, y: 60 })
print("OUT " + JSON.stringify({ size: [value.width, value.height], named: picture.frameId === value.frameId, image: "image" in value }))`,
  py: `import json
app = computer.getApp("Notes")
receipt = app.screenshot()
value = receipt["value"]
app.scroll(10, 20, 0, 80)
app.drag({"x": 10, "y": 10}, {"x": 50, "y": 60})
print("OUT " + json.dumps({"size": [value["width"], value["height"]], "named": receipt["picture"]["frameId"] == value["frameId"], "image": "image" in value}))`,
}
