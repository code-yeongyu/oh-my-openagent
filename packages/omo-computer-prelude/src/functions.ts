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

/** Error receipts carry freshness, not screen contents. Read explicitly for the full observation. */
function stopObservation(value: unknown): { readonly generation: number } | null {
  if (!value || typeof value !== "object" || !("generation" in value)) return null
  const { generation } = value
  return typeof generation === "number" && Number.isSafeInteger(generation) && generation >= 0 ? { generation } : null
}

export class ComputerCellStopped extends Error {
  readonly code = "COMPUTER_CELL_STOPPED"
  readonly stop: unknown
  readonly step: unknown
  readonly report: unknown
  readonly observation: ReturnType<typeof stopObservation>
  readonly toolCallId: unknown
  readonly reports: unknown
  readonly auditIds: unknown

  constructor(stop: unknown, receipt: object) {
    super("Computer cell stopped")
    this.name = "ComputerCellStopped"
    this.stop = stop
    this.step = stop && typeof stop === "object" && "step" in stop ? stop.step : null
    this.report = "report" in receipt ? receipt.report : null
    this.observation = "observation" in receipt ? stopObservation(receipt.observation) : null
    this.toolCallId = "toolCallId" in receipt ? receipt.toolCallId : null
    this.reports = "reports" in receipt ? receipt.reports : null
    this.auditIds = "auditIds" in receipt ? receipt.auditIds : null
  }
}

function checked<T>(receipt: T): T {
  if (receipt && typeof receipt === "object" && "stop" in receipt && receipt.stop != null) {
    throw new ComputerCellStopped(receipt.stop, receipt)
  }
  return receipt
}

/** Bind functions in the existing kernel. The bridge owns the tool call and its receipt. */
export function createComputerPrelude<Call, Batch>(tool: Bridge<Call, Batch>) {
  function call(method: string, args: (string | number)[], id?: string) {
    const prefix = id === undefined ? [] : [{ method: "window", args: [id] }]
    return tool.computer({ action: "call", chain: [...prefix, { method, args }] }).then(checked)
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
        tool.computer_actions({ action: "batch", target: id ?? "desktop", actions }).then(checked),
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
