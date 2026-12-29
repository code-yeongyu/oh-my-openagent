// Scripted fake senpi RPC child for senpi-task runner tests.
// Speaks the newline-delimited JSON RPC protocol on stdin/stdout.
// Behavior is driven by the incoming commands plus a few env flags:
//   FAKE_IGNORE_TERM=1   install a SIGTERM handler that ignores it (proves SIGKILL escalation)
//   FAKE_EMIT_UI=1       emit an extension_ui_request confirm at startup
//   FAKE_EMIT_UI_FRAME=<json> emit this extension_ui_request at startup instead
//   FAKE_PERMISSION_PRESET=refuse answer set_permission_preset with an error (an engine without the record)
//   FAKE_PERMISSION_PRESET=apply-then-refuse apply the preset (announce it) but answer with an error (a lost ack)
//   FAKE_EMIT_MALFORMED=1 emit one malformed line then a valid event at startup
//   FAKE_CAPABILITIES=a,b get_protocol_info advertises these capabilities (unset: retry_fallback_command,
//                        as the pinned engine does; set it empty for an engine without it)
//   FAKE_COMMAND_LOG=path append every received command as one JSON line
//   FAKE_ACK_COMMAND=1 acknowledge each logged command with a session_info_changed event
//   FAKE_RETRY_FALLBACK=refuse|hang|exit answer set_retry_fallback with an error, never answer it, or exit on it
//   FAKE_PROTOCOL_INFO=after-prompt hold the get_protocol_info answer until a prompt arrives (a probe answered late)
//   FAKE_PROTOCOL_INFO=no-data answer get_protocol_info with success and no data (an engine that names no capabilities)
//   FAKE_BOOT_BUSY_MS=<ms> burn CPU for this long before reading any command (a slow cold engine start)
//   FAKE_SCOPED_MODELS=refuse|drop answer set_scoped_models with an error, or accept it and keep no scope (an engine
//                        whose client drops the refusal); otherwise get_state reports the scope it was sent
//   FAKE_PROMPT_REFUSAL=<json> refuse every prompt with this payload merged into the failed response
//                        (e.g. {"error":"...","errorCode":"provider_credentials_missing","errorData":{...}})
import { appendFileSync } from "node:fs"
import { createInterface } from "node:readline"
import { kill } from "node:process"

let promptSeen = false
let heldProtocolInfo
let scopedModels = []

function emit(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`)
}

function respond(command, id, extra) {
  emit({ type: "response", command, id, success: true, ...(extra ?? {}) })
}

function reject(command, id, error) {
  emit({ type: "response", command, id, success: false, error })
}

function assistantMessage(text, stopReason = "endTurn", errorMessage) {
  return {
    role: "assistant",
    content: text.length === 0 ? [] : [{ type: "text", text }],
    stopReason,
    ...(errorMessage === undefined ? {} : { errorMessage }),
  }
}

function completeTurn(text) {
  emit({ type: "message_end", message: assistantMessage(text) })
  emit({ type: "agent_end", willRetry: false, messages: [assistantMessage(text)] })
  emit({ type: "agent_idle" })
}

function handlePrompt(cmd) {
  const message = typeof cmd.message === "string" ? cmd.message : ""
  if (cmd.streamingBehavior === "followUp") {
    respond("prompt", cmd.id)
    emit({ type: "queue_update", steering: [], followUp: [message] })
    if (message === "empty-followup") {
      emit({ type: "agent_start" })
      emit({ type: "agent_end", willRetry: false, messages: [] })
      emit({ type: "agent_idle" })
    }
    return
  }
  if (process.env.FAKE_PROMPT_REFUSAL) {
    emit({
      type: "response",
      command: "prompt",
      id: cmd.id,
      success: false,
      ...JSON.parse(process.env.FAKE_PROMPT_REFUSAL),
    })
    return
  }
  if (message.startsWith("delay:")) {
    const [, msRaw] = message.split(":")
    const ms = Number.parseInt(msRaw, 10)
    setTimeout(() => respond("prompt", cmd.id), Number.isFinite(ms) ? ms : 0)
    return
  }
  if (message.startsWith("crash:")) {
    const [, codeRaw, ...rest] = message.split(":")
    process.stderr.write(rest.join(":"))
    process.exit(Number.parseInt(codeRaw, 10))
    return
  }
  if (message.startsWith("prompt-error:")) {
    reject("prompt", cmd.id, message.slice("prompt-error:".length))
    return
  }
  if (message.startsWith("turn-error:")) {
    const errorMessage = message.slice("turn-error:".length)
    const failed = assistantMessage("", "error", errorMessage)
    respond("prompt", cmd.id)
    emit({ type: "agent_start" })
    emit({ type: "message_end", message: failed })
    emit({ type: "agent_end", willRetry: false, messages: [failed] })
    emit({ type: "agent_idle" })
    return
  }
  if (message.startsWith("exit:")) {
    respond("prompt", cmd.id)
    process.exit(Number.parseInt(message.slice("exit:".length), 10))
    return
  }
  if (message === "diesignal") {
    respond("prompt", cmd.id)
    emit({ type: "agent_start" })
    kill(process.pid, "SIGKILL")
    return
  }
  if (message.startsWith("finish:")) {
    respond("prompt", cmd.id)
    emit({ type: "agent_start" })
    completeTurn(message.slice("finish:".length))
    setTimeout(() => process.exit(0), 20)
    return
  }
  respond("prompt", cmd.id)
  emit({ type: "agent_start" })
  if (message === "hold") {
    return
  }
  completeTurn(message)
}

function handleSteer(cmd) {
  respond("steer", cmd.id)
  emit({ type: "queue_update", steering: [cmd.message], followUp: [] })
  if (cmd.message === "complete") {
    completeTurn("steered-complete")
  }
}

function handleCommand(cmd) {
  switch (cmd.type) {
    case "prompt":
      return handlePrompt(cmd)
    case "steer":
      return handleSteer(cmd)
    case "follow_up":
      respond("follow_up", cmd.id)
      return emit({ type: "queue_update", steering: [], followUp: [cmd.message] })
    case "abort":
      respond("abort", cmd.id)
      emit({ type: "agent_end", willRetry: false, messages: [] })
      return emit({ type: "agent_idle" })
    case "get_protocol_info":
      if (process.env.FAKE_PROTOCOL_INFO === "after-prompt" && !promptSeen) {
        heldProtocolInfo = cmd
        return
      }
      if (process.env.FAKE_PROTOCOL_INFO === "no-data") return respond("get_protocol_info", cmd.id)
      return respond("get_protocol_info", cmd.id, {
        data: {
          protocolVersion: 1,
          capabilities: (process.env.FAKE_CAPABILITIES ?? "retry_fallback_command")
            .split(",")
            .filter((entry) => entry.length > 0),
        },
      })
    case "set_permission_preset":
      if (process.env.FAKE_PERMISSION_PRESET === "refuse")
        return reject("set_permission_preset", cmd.id, "unknown command type: set_permission_preset")
      if (process.env.FAKE_PERMISSION_PRESET === "apply-then-refuse") {
        emit({ type: "session_info_changed", name: `preset:${cmd.permissionPreset}` })
        return reject("set_permission_preset", cmd.id, "the reply was lost")
      }
      respond("set_permission_preset", cmd.id, {
        data: {
          permissionPreset: cmd.permissionPreset,
          permissionPresetSource: "client",
          permissionPresetStatus: "applied",
        },
      })
      return emit({ type: "session_info_changed", name: `preset:${cmd.permissionPreset}` })
    case "set_retry_fallback":
      if (process.env.FAKE_RETRY_FALLBACK === "hang") return
      if (process.env.FAKE_RETRY_FALLBACK === "exit") return process.exit(3)
      if (process.env.FAKE_RETRY_FALLBACK === "refuse")
        return reject("set_retry_fallback", cmd.id, "set_retry_fallback is refused once a turn has started")
      return respond("set_retry_fallback", cmd.id)
    case "set_scoped_models":
      if (process.env.FAKE_SCOPED_MODELS === "refuse")
        return reject("set_scoped_models", cmd.id, "set_scoped_models is not granted on this connection")
      if (process.env.FAKE_SCOPED_MODELS !== "drop") scopedModels = cmd.models
      return respond("set_scoped_models", cmd.id)
    case "get_state":
      return respond("get_state", cmd.id, {
        data: {
          sessionId: "fake-session",
          scopedModels,
          thinkingLevel: "medium",
          isStreaming: false,
          isCompacting: false,
          steeringMode: "all",
          followUpMode: "all",
          autoCompactionEnabled: false,
          messageCount: 1,
          pendingMessageCount: 0,
        },
      })
    default:
      return respond(cmd.type ?? "unknown", cmd.id)
  }
}

function handleLine(line) {
  const trimmed = line.trim()
  if (!trimmed) {
    return
  }
  const parsed = JSON.parse(trimmed)
  if (process.env.FAKE_COMMAND_LOG) appendFileSync(process.env.FAKE_COMMAND_LOG, `${JSON.stringify(parsed)}\n`)
  if (process.env.FAKE_ACK_COMMAND === "1") emit({ type: "session_info_changed", name: `command:${parsed.type}` })
  if (parsed.type === "prompt" && !promptSeen) {
    promptSeen = true
    if (heldProtocolInfo) {
      const held = heldProtocolInfo
      heldProtocolInfo = undefined
      handleCommand(held)
    }
  }
  if (parsed.type === "extension_ui_response") {
    const outcome =
      typeof parsed.value === "string"
        ? `value:${parsed.value}`
        : parsed.confirmed === false
          ? "denied"
          : parsed.cancelled
            ? "cancelled"
            : "confirmed"
    emit({ type: "session_info_changed", name: `ui:${outcome}` })
    return
  }
  handleCommand(parsed)
}

if (process.env.FAKE_IGNORE_TERM === "1") {
  process.on("SIGTERM", () => {})
  setInterval(() => {}, 1_000)
  emit({ type: "session_info_changed", name: "ready" })
}

if (process.env.FAKE_EMIT_MALFORMED === "1") {
  process.stdout.write("this-is-not-json\n")
  emit({ type: "agent_start" })
}

if (process.env.FAKE_EMIT_UI_FRAME) {
  const frame = JSON.parse(process.env.FAKE_EMIT_UI_FRAME)
  setTimeout(() => emit({ type: "extension_ui_request", ...frame }), 5)
}

if (process.env.FAKE_EMIT_UI === "1") {
  setTimeout(() => {
    emit({ type: "extension_ui_request", id: "ui-1", method: "confirm", title: "t", message: "m" })
  }, 5)
}

const bootUntil = Date.now() + Number(process.env.FAKE_BOOT_BUSY_MS ?? 0)
while (Date.now() < bootUntil) {}
createInterface({ input: process.stdin }).on("line", handleLine)
