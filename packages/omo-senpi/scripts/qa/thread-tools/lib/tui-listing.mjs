// Public thread rows describe liveness without exposing the endpoint or its legacy alive flag.
export function isListedTerminal(row) {
  return (
    row?.surface === "tui" &&
    row.liveness?.kind === "running" &&
    (row.liveness.activity === "idle" || row.liveness.activity === "running") &&
    !Object.hasOwn(row, "endpoint") &&
    !Object.hasOwn(row, "alive")
  )
}

// Recheck the terminal after listing. A registry record alone cannot prove that it still owns this session.
export async function terminalOwnsSession({ client, durableId, sessionPath }) {
  const [protocol, listed] = await Promise.all([
    client.request({ type: "get_protocol_info" }),
    client.request({ type: "list_sessions" }),
  ])
  const sessions = listed.data?.sessions
  return (
    protocol.success === true &&
    protocol.data?.endpoint_kind === "tui" &&
    listed.success === true &&
    Array.isArray(sessions) &&
    sessions.length === 1 &&
    sessions[0]?.kind === "interactive" &&
    sessions[0].surface === "tui" &&
    typeof durableId === "string" &&
    durableId.length > 0 &&
    sessions[0].sessionId === durableId &&
    typeof sessionPath === "string" &&
    sessionPath.length > 0 &&
    sessions[0].sessionPath === sessionPath
  )
}
