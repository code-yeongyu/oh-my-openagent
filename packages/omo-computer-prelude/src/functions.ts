type Button = "left" | "middle" | "right"
type Action =
  | { readonly action: "screenshot" }
  | { readonly action: "type"; readonly text: string; readonly include_screenshot?: boolean }
  | {
      readonly action: "click" | "double_click"
      readonly x: number
      readonly y: number
      readonly button?: Button
      readonly include_screenshot?: boolean
    }

interface Bridge<Call, Batch> {
  computer(input: {
    readonly action: "call"
    readonly chain: readonly { readonly method: string; readonly args: readonly (string | number)[] }[]
  }): Promise<Call>
  computer_actions(input: {
    readonly action: "batch"
    readonly target: string
    readonly actions: readonly Action[]
  }): Promise<Batch>
}

/** Bind functions in the existing kernel. The bridge owns the tool call and its receipt. */
export function createComputerPrelude<Call, Batch>(tool: Bridge<Call, Batch>) {
  function call(method: string, args: (string | number)[], id?: string) {
    const prefix = id === undefined ? [] : [{ method: "window", args: [id] }]
    return tool.computer({ action: "call", chain: [...prefix, { method, args }] })
  }

  function helpers(id?: string) {
    function targeted(method: string, ...args: (string | number)[]) {
      return call(method, id === undefined ? ["desktop", ...args] : args, id)
    }
    return {
      screenshot: () => targeted("screenshot"),
      observe: () => targeted("observe"),
      click: (x: number, y: number, button: Button = "left") => targeted("click", x, y, button),
      doubleClick: (x: number, y: number, button: Button = "left") => targeted("doubleClick", x, y, button),
      type: (text: string) => targeted("type", text),
      batch: (actions: readonly Action[]) =>
        tool.computer_actions({ action: "batch", target: id ?? "desktop", actions }),
    }
  }

  return {
    ...helpers(),
    capabilities: () => call("capabilities", []),
    displays: () => call("displays", []),
    window(id: string) {
      if (typeof id !== "string" || !id.trim()) throw new TypeError("Expected window ID")
      return helpers(id)
    },
    ax: {
      node: (ref: string) => call("ax.node", [ref]),
      children: (ref: string) => call("ax.children", [ref]),
      drill: (ref: string) => call("ax.drill", [ref]),
    },
  }
}
