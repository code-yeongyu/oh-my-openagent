import { type ComputerStep, invalidArguments } from "@oh-my-opencode/omo-computer-sdk"

export type Fields = Readonly<Record<string, unknown>>

export function isRecord(data: unknown): data is Fields {
  return (
    typeof data === "object" &&
    data !== null &&
    !Array.isArray(data) &&
    (Object.getPrototypeOf(data) === Object.prototype || Object.getPrototypeOf(data) === null)
  )
}

export function only(data: Fields, ...fields: string[]) {
  if (Object.keys(data).some((key) => !fields.includes(key))) invalidArguments("Unexpected field")
}

function target(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) invalidArguments("Expected target")
  return value
}

function isButton(value: unknown): value is "left" | "middle" | "right" {
  return value === "left" || value === "right" || value === "middle"
}

function point(value: unknown): { readonly x: number; readonly y: number } {
  if (!isRecord(value)) invalidArguments("Expected a point")
  only(value, "x", "y")
  if (typeof value.x !== "number" || typeof value.y !== "number") invalidArguments("Expected a point")
  return { x: value.x, y: value.y }
}

/** The options a helper takes. The SDK checks their values. */
function options(value: unknown, ...allowed: string[]): Fields {
  if (value === undefined) return {}
  if (!isRecord(value)) invalidArguments("Expected options")
  only(value, ...allowed)
  return value
}

function step(method: unknown, args: readonly unknown[]): ComputerStep {
  const [id, first, second, button = "left"] = args
  switch (method) {
    case "displays":
    case "capabilities":
      if (args.length === 0) return { method, params: {} }
      break
    case "capture":
    case "screenshot":
      if (args.length <= 1) return { method: "capture", params: { target: args.length ? target(id) : "desktop" } }
      break
    case "observe":
      if (args.length === 1 || args.length === 2) {
        return {
          method,
          params: { ...options(first, "since", "query", "settle"), target: target(id) },
        }
      }
      break
    case "getApp":
      if (args.length === 1 || args.length === 2) {
        return { method: "apps.get", params: { ...options(first, "window"), name: target(id) } }
      }
      break
    case "ax.node":
    case "ax.children":
    case "ax.drill":
      if (args.length === 1) return { method, params: { ref: target(id) } }
      break
    case "ax.perform":
    case "ax.setValue":
      if (args.length !== 2 || typeof first !== "string") break
      return method === "ax.perform"
        ? { method, params: { ref: target(id), action: first } }
        : { method, params: { ref: target(id), value: first } }
    case "pressKey":
      if (args.length === 2) return { method: "press", params: { target: target(id), chord: target(first) } }
      break
    case "typeText":
    case "type":
      if (args.length === 2 && typeof first === "string") {
        return { method: "typeText", params: { target: target(id), text: first } }
      }
      break
    case "click":
    case "doubleClick":
      if (args.length <= 4 && typeof first === "number" && typeof second === "number" && isButton(button)) {
        return {
          method: "click",
          params: {
            target: target(id),
            x: first,
            y: second,
            button,
            count: method === "click" ? 1 : 2,
          },
        }
      }
      break
    case "scroll": {
      const [, , , dx, dy] = args
      if (
        args.length === 5 &&
        typeof first === "number" &&
        typeof second === "number" &&
        typeof dx === "number" &&
        typeof dy === "number"
      ) {
        return { method, params: { target: target(id), x: first, y: second, dx, dy } }
      }
      break
    }
    case "drag":
      if (args.length <= 4 && isButton(button)) {
        return { method, params: { target: target(id), from: point(first), to: point(second), button } }
      }
      break
  }
  return invalidArguments("Unsupported helper or invalid arguments")
}

export function parseCall(data: unknown): ComputerStep[] {
  if (!isRecord(data)) invalidArguments("Expected call")
  if (data.action === "capabilities") {
    only(data, "action")
    return [step("capabilities", [])]
  }
  only(data, "action", "chain")
  if (data.action !== "call" || !Array.isArray(data.chain)) invalidArguments("Expected call chain")
  const steps: ComputerStep[] = []
  let windowId: string | undefined
  for (const item of data.chain) {
    if (!isRecord(item)) invalidArguments("Expected helper")
    only(item, "method", "args")
    const { method, args = [] } = item
    if (!Array.isArray(args)) invalidArguments("Expected positional arguments")
    if (method === "window") {
      if (args.length !== 1 || steps.length || windowId || data.chain.length !== 2) {
        invalidArguments("Expected window and one helper")
      }
      windowId = target(args[0])
    } else {
      const call = step(method, windowId ? [windowId, ...args] : args)
      if (windowId && !("target" in call.params)) invalidArguments("Expected window helper")
      steps.push(call)
    }
  }
  return steps
}

function action(item: unknown, id: string): ComputerStep[] {
  if (!isRecord(item)) invalidArguments("Expected action")
  const fields = ["action", "include_screenshot"]
  const { include_screenshot: capture = false } = item
  if (typeof capture !== "boolean") invalidArguments("Expected screenshot flag")
  const steps: ComputerStep[] = []
  switch (item.action) {
    case "screenshot":
      only(item, "action")
      return [step("capture", [id])]
    case "type":
      only(item, ...fields, "text")
      steps.push(step("type", [id, item.text]))
      break
    case "press_key":
      only(item, ...fields, "chord")
      steps.push(step("pressKey", [id, item.chord]))
      break
    case "perform_action":
      only(item, ...fields, "ref", "name")
      steps.push(step("ax.perform", [item.ref, item.name]))
      break
    case "set_value":
      only(item, ...fields, "ref", "value")
      steps.push(step("ax.setValue", [item.ref, item.value]))
      break
    case "click":
    case "double_click":
      only(item, ...fields, "x", "y", "button")
      steps.push(step(item.action === "click" ? "click" : "doubleClick", [id, item.x, item.y, item.button]))
      break
    case "scroll":
      only(item, ...fields, "x", "y", "dx", "dy")
      steps.push(step("scroll", [id, item.x, item.y, item.dx, item.dy]))
      break
    case "drag":
      only(item, ...fields, "from", "to", "button")
      steps.push(step("drag", [id, item.from, item.to, item.button]))
      break
    default:
      invalidArguments("Unsupported batch action")
  }
  if (capture) steps.push(step("capture", [id]))
  return steps
}

export function parseActions(data: unknown): ComputerStep[] {
  if (!isRecord(data)) invalidArguments("Expected actions")
  const { target: name = "desktop", ...request } = data
  const id = target(name)
  if (request.action !== "batch") return action(request, id)
  only(request, "action", "actions")
  if (!Array.isArray(request.actions)) invalidArguments("Expected batch")
  const steps: ComputerStep[] = []
  for (const item of request.actions) steps.push(...action(item, id))
  return steps
}
