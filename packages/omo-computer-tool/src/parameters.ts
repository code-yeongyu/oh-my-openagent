const strict = { additionalProperties: false } as const

/** The published `computer` parameters: one root object, three actions, no code cell. */
export const computerParameters = {
  type: "object",
  required: ["action"],
  properties: {
    action: {
      enum: ["call", "capabilities", "close"],
      type: "string",
      description: "call: one desktop helper chain; capabilities: host report; close: end the session",
    },
    chain: {
      type: "array",
      items: {
        type: "object",
        required: ["method"],
        properties: {
          method: {
            type: "string",
            description: "desktop helper name, e.g. screenshot, window, click, clipboard.read",
          },
          args: { type: "array", items: {}, description: "positional helper arguments" },
        },
        ...strict,
      },
      description:
        "call (required): one desktop helper call, optionally followed by one call on the window/element it returns",
    },
  },
  ...strict,
} as const

const button = {
  enum: ["left", "right", "middle"],
  type: "string",
  description: "click, double_click, move, drag: mouse button (default left)",
} as const

const ACTIONS = ["screenshot", "click", "double_click", "move", "drag", "scroll", "type", "keypress", "wait"] as const

const flatActionFields = {
  x: { type: "number", description: "click, double_click, move, drag (start), scroll (required): x pixel" },
  y: { type: "number", description: "click, double_click, move, drag (start), scroll (required): y pixel" },
  button,
  to_x: { type: "number", description: "drag (required): end x pixel" },
  to_y: { type: "number", description: "drag (required): end y pixel" },
  scroll_x: {
    type: "number",
    description:
      "scroll (required): horizontal scroll distance in pixels on every OS (one wheel notch is about 40 px); positive scrolls right",
  },
  scroll_y: {
    type: "number",
    description:
      "scroll (required): vertical scroll distance in pixels on every OS (one wheel notch is about 40 px); positive moves the view toward the end of the content (down)",
  },
  text: { type: "string", description: "type (required): text to type" },
  keys: {
    type: "array",
    items: { type: "string" },
    minItems: 1,
    description: "keypress (required): keys pressed together",
  },
  ms: { type: "integer", minimum: 0, description: "wait (required): milliseconds" },
  timeout: { type: "number", exclusiveMinimum: 0, description: "Maximum time in seconds for this action." },
  include_screenshot: { type: "boolean", description: "Capture a screenshot after the action." },
} as const

/** The published `computer_actions` (CUA) parameters, unchanged from the shipped tool. */
export const computerActionsParameters = {
  type: "object",
  required: ["action"],
  properties: {
    action: {
      enum: [...ACTIONS, "batch"],
      type: "string",
      description: "The action to perform, or batch to run `actions` in order",
    },
    actions: {
      type: "array",
      items: {
        type: "object",
        required: ["action"],
        properties: {
          action: { enum: [...ACTIONS], type: "string", description: "The action to perform" },
          ...flatActionFields,
        },
        ...strict,
      },
      minItems: 1,
      description: "batch (required): actions to execute in order",
    },
    ...flatActionFields,
  },
  ...strict,
} as const
