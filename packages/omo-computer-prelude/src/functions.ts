type Button = "left" | "middle" | "right"
/** A pixel of the window's latest screenshot. */
interface Point {
  readonly x: number
  readonly y: number
}
type Action =
  | { readonly action: "screenshot" }
  | { readonly action: "type"; readonly text: string; readonly include_screenshot?: boolean }
  | { readonly action: "press_key"; readonly chord: string; readonly include_screenshot?: boolean }
  | {
      readonly action: "perform_action"
      readonly ref: string
      readonly name: string
      readonly include_screenshot?: boolean
    }
  | {
      readonly action: "set_value"
      readonly ref: string
      readonly value: string
      readonly include_screenshot?: boolean
    }
  | {
      readonly action: "click" | "double_click"
      readonly x: number
      readonly y: number
      readonly button?: Button
      readonly include_screenshot?: boolean
    }
  | {
      readonly action: "scroll"
      readonly x: number
      readonly y: number
      readonly dx: number
      readonly dy: number
      readonly include_screenshot?: boolean
    }
  | {
      readonly action: "drag"
      readonly from: Point
      readonly to: Point
      readonly button?: Button
      readonly include_screenshot?: boolean
    }

interface ObserveOptions {
  /** The generation of an observation you still have: the answer is a diff when one is shorter and lossless. */
  readonly since?: number
  /** Only the elements that match, each with its ancestors. */
  readonly query?: string
  /** How long the window must be quiet first, and how long to wait for that. */
  readonly settle?: { readonly quietMs?: number; readonly timeoutMs?: number }
}
type Argument = string | number | Point | ObserveOptions | { readonly window: string }
type Request =
  | {
      readonly action: "call"
      readonly chain: readonly { readonly method: string; readonly args: readonly Argument[] }[]
    }
  | { readonly action: "batch"; readonly target: string; readonly actions: readonly Action[] }
  | { readonly action: "picture"; readonly frameId: string }
  | { readonly action: "diagnose" }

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
  /** The apps the engine did not take back: their windows stay reserved for a few seconds. */
  readonly unreleased: unknown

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
    this.unreleased = "unreleased" in receipt ? receipt.unreleased : null
  }
}

/** A call that did not do what it was asked, with the receipt of what it did before it ended. */
/** An error that no cell catches reaches the model as this text alone. */
function failureText({ code, reason, message, candidates }: Readonly<Record<string, unknown>>): string {
  const why = reason == null ? String(code) : `${String(code)} (${String(reason)})`
  const text = message == null ? why : `${why}: ${String(message)}`
  if (!Array.isArray(candidates) || candidates.length === 0) return text
  const fits = candidates.map((one) => `${one.id ?? one.appKey} ${JSON.stringify(one.title ?? one.name ?? "")}`)
  return `${text}. It fits ${fits.join(", ")}. Name one of them.`
}

class ComputerError extends Error {
  readonly code: unknown
  readonly reason: unknown
  readonly step: unknown
  readonly report: unknown
  readonly reports: unknown
  readonly auditIds: unknown
  readonly disposition: unknown
  /** How far an input got before it was stopped, as { count, of }. */
  readonly delivered: unknown
  readonly observation: ReturnType<typeof stopObservation>
  /** The windows or apps an ambiguous name fits. Name one of them. */
  readonly candidates: unknown
  /** The apps the engine did not take back: their windows stay reserved for a few seconds. */
  readonly unreleased: unknown
  readonly toolCallId: unknown

  constructor(failure: object, receipt: object) {
    const fields: Readonly<Record<string, unknown>> = { ...receipt, ...failure }
    super(failureText(fields))
    this.name = "ComputerError"
    this.code = fields.code
    this.reason = fields.reason ?? null
    this.step = fields.step ?? null
    this.report = fields.report ?? null
    this.reports = fields.reports ?? null
    this.auditIds = fields.auditIds ?? null
    this.disposition = fields.disposition ?? null
    this.delivered = fields.delivered ?? null
    this.observation = stopObservation(fields.observation)
    this.candidates = fields.candidates ?? null
    this.unreleased = fields.unreleased ?? null
    this.toolCallId = fields.toolCallId ?? null
  }
}

function checked<T>(receipt: T): T {
  if (!receipt || typeof receipt !== "object") return receipt
  if ("stop" in receipt && receipt.stop != null) throw new ComputerCellStopped(receipt.stop, receipt)
  if ("failure" in receipt && receipt.failure && typeof receipt.failure === "object") {
    throw new ComputerError(receipt.failure, receipt)
  }
  return receipt
}

/** The frame whose pixels the host keeps for this receipt. */
function pictureOf(receipt: unknown): string | undefined {
  const picture = receipt && typeof receipt === "object" && "picture" in receipt ? receipt.picture : null
  if (!picture || typeof picture !== "object" || !("frameId" in picture)) return undefined
  return typeof picture.frameId === "string" ? picture.frameId : undefined
}

function appOf(receipt: unknown): { readonly id: string } {
  const app = receipt && typeof receipt === "object" && "value" in receipt ? receipt.value : null
  if (!app || typeof app !== "object" || !("id" in app) || typeof app.id !== "string") {
    throw new TypeError("getApp returned no app")
  }
  return { ...app, id: app.id }
}

/**
 * Bind functions in the existing kernel. `send` is the host's one entry; it owns the call ID and the receipt.
 * `show` is the kernel's display, which puts an image in front of the model.
 */
export function createComputerPrelude<Receipt>(
  send: (request: Request) => Promise<Receipt>,
  show: (image: Receipt) => void,
) {
  function call(method: string, args: Argument[], id?: string) {
    const prefix = id === undefined ? [] : [{ method: "window", args: [id] }]
    return send({ action: "call", chain: [...prefix, { method, args }] }).then(checked)
  }

  /** An answer is an image or data, never both, so the picture is a call of its own. */
  async function shown(receipt: Receipt): Promise<Receipt> {
    const frameId = pictureOf(receipt)
    if (frameId !== undefined) show(checked(await send({ action: "picture", frameId })))
    return receipt
  }

  /** The batch has sent its input. A picture that fails must not cost the caller the receipt of it. */
  function shownAfterInput(receipt: Receipt): Promise<Receipt> {
    return shown(receipt).catch((error: unknown) => {
      const { code, message } = Object(error)
      return Object.assign(Object(receipt), { pictureFailure: { code, message } })
    })
  }

  function helpers(id?: string) {
    function targeted(method: string, ...args: Argument[]) {
      return call(method, id === undefined ? ["desktop", ...args] : args, id)
    }
    return {
      /** Shows you the frame. The receipt has its size and id; clicks take its pixels. */
      screenshot: () => targeted("screenshot").then(shown),
      observe: (options?: ObserveOptions) => targeted("observe", ...(options === undefined ? [] : [options])),
      click: (x: number, y: number, button: Button = "left") => targeted("click", x, y, button),
      doubleClick: (x: number, y: number, button: Button = "left") => targeted("doubleClick", x, y, button),
      /** Pixels, positive right and down, over a point of the window. A wheel notch is 40. */
      scroll: (x: number, y: number, dx: number, dy: number) => targeted("scroll", x, y, dx, dy),
      /** One press from `from` to `to`. The engine releases the button however the call ends. */
      drag: (from: Point, to: Point, button: Button = "left") => targeted("drag", from, to, button),
      type: (text: string) => targeted("type", text),
      /** Keys like "Return" or "cmd+l", to the window's focus. Return in an address field waits for its page. */
      pressKey: (chord: string) => targeted("pressKey", chord),
      /** Shows you its last frame, when it takes any. */
      batch: (actions: readonly Action[]) =>
        send({ action: "batch", target: id ?? "desktop", actions })
          .then(checked)
          .then(shownAfterInput),
    }
  }

  return {
    ...helpers(),
    ComputerCellStopped,
    ComputerError,
    capabilities: () => call("capabilities", []),
    /** What computer use lacks here, and what the user does about each `problem`. It asks and changes nothing. */
    diagnose: () => send({ action: "diagnose" }).then(checked),
    displays: () => call("displays", []),
    /**
     * The app with this exact name or app key: its handle, first `observation` and `tips`, with the window helpers.
     * It is opened in the background when it has no window. The handle lasts for this turn.
     */
    async getApp(name: string, options?: { readonly window: string }) {
      const receipt = await call("getApp", [name, ...(options === undefined ? [] : [options])])
      const app = appOf(receipt)
      return { ...app, receipt, ...helpers(app.id) }
    },
    window(id: string) {
      if (typeof id !== "string" || !id.trim()) throw new TypeError("Expected window ID")
      return helpers(id)
    },
    ax: {
      node: (ref: string) => call("ax.node", [ref]),
      children: (ref: string) => call("ax.children", [ref]),
      drill: (ref: string) => call("ax.drill", [ref]),
      /** One of the element's own actions, as `node(ref)` lists them. */
      performAction: (ref: string, name: string) => call("ax.perform", [ref, name]),
      /** The report's evidence says what the element shows afterwards; another value stops the cell. */
      setValue: (ref: string, value: string) => call("ax.setValue", [ref, value]),
    },
  }
}
