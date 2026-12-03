import { describe, expect, test } from "bun:test"
import { acceptedControls, LEGACY_TUI_COMMANDS, tuiCommandsFrom } from "./endpoint-controls"

// senpi session-control-commands.ts `TUI_CONTROL_COMMANDS` on a terminal with session controls and graceful close.
const CURRENT_TERMINAL = tuiCommandsFrom({
  commands: [
    ...LEGACY_TUI_COMMANDS,
    "get_available_models",
    "set_model",
    "get_available_thinking_levels",
    "set_thinking_level",
    "interrupt",
    "unload_session",
  ],
})

describe("acceptedControls", () => {
  test("#given a terminal that takes unload_session #when its controls are listed #then close is among them, as a graceful close works on it (omo#15148)", () => {
    expect(acceptedControls("tui", CURRENT_TERMINAL)).toEqual([
      "send",
      "read",
      "rename",
      "set_model",
      "set_reasoning",
      "interrupt",
      "close",
    ])
  })

  test("#given a terminal from before session controls #when its controls are listed #then it offers no close", () => {
    expect(acceptedControls("tui", tuiCommandsFrom({}))).toEqual(["send", "read", "rename"])
  })

  test("#given a host #when its controls are listed #then it offers close", () => {
    expect(acceptedControls("rpc_host", undefined)).toContain("close")
  })
})
