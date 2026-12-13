// The mock provider's script for the rollback live rows: which step each request gets, routed by the current user turn.

export function stepFor(body, state) {
  const text = JSON.stringify(body.messages ?? [])
  // The full history contains prior child prompts and task results. Route by the current user
  // turn so a resumed parent is not mistaken for its child.
  const latestUser = [...(body.messages ?? [])].reverse().find((message) => message.role === "user")
  const prompt = JSON.stringify(latestUser?.content ?? "")
  const child = /rollback ([a-z-]+) child/.exec(prompt)
  if (child !== null) {
    const label = child[1]
    if (state.resumePhase) {
      return {
        type: "text",
        text: `${label} R0 continuation complete`,
        releaseTimeoutMs: 600_000,
        // Children answer first; a parent is released only once its child's record settled, since
        // only a live parent writes that record.
        releaseWhen: () => state.resumeChildRelease || state.resumeRelease,
      }
    }
    state.arrivals[label] ??= Date.now()
    state.interruptReady[label] ??= Promise.withResolvers()
    return {
      type: "text",
      text: `${label} child stream complete`,
      releaseTimeoutMs: 600_000,
      releaseWhen: () => {
        const ready = state.releaseRequested && Date.now() - state.arrivals[label] >= 5_000
        if (ready) state.interruptReady[label].resolve()
        if (ready) state.released[label] ??= Date.now()
        return ready
      },
    }
  }
  const resumed = /resume-parent task=(st_[0-9a-f]+)/.exec(prompt)
  if (resumed !== null) {
    if (/"(?:name|toolName)":"task_output"/.test(text)) {
      return {
        type: "text",
        text: "R0 parent resume complete",
        releaseTimeoutMs: 600_000,
        releaseWhen: () => state.resumeRelease,
      }
    }
    return { type: "tool_call", name: "task_output", arguments: { task_id: resumed[1], mode: "status" } }
  }
  const parent = /rollback parent ([a-z-]+)/.exec(prompt)
  if (parent !== null) {
    if (/"(?:name|toolName)":"task"/.test(text)) {
      return {
        type: "text",
        text: "parent detached",
        releaseTimeoutMs: 600_000,
        releaseWhen: () => state.releaseRequested,
      }
    }
    const label = parent[1]
    return {
      type: "tool_call",
      name: "task",
      arguments: {
        category: "proc",
        run_in_background: true,
        name: `rollback-${label}`,
        prompt: `rollback ${label} child`,
      },
    }
  }
  return { type: "text", text: "rollback live fallback" }
}
