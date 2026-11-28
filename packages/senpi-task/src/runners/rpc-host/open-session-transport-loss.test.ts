import { afterEach, describe, expect, test } from "bun:test"

import { RunnerError } from "../in-process/runner-error"
import { childSpec } from "../rpc-host.test-support"
import { HostUnavailableError } from "./daemon"
import { openTaskHostSession } from "./open-session"
import { childOpenInput, sessionClientHarness } from "./session-client.test-support"

const harness = sessionClientHarness()
const { fakeHost, hostClient } = harness

afterEach(harness.release)

describe("open_session when the host dies mid-open", () => {
  test("#given an open in flight #when the host process dies #then the session client rejects with the engine's transport-gone cut, unwrapped", async () => {
    // given
    const host = await fakeHost()
    host.withholdReply("open_session")
    const client = hostClient(host)
    const opening = client.open(childOpenInput("/tmp/sessions/mid-open.jsonl")).catch((error: unknown) => error)
    await host.waitForCommand("open_session")

    // when
    host.crash()
    const failure = await opening

    // then - the cut stays the engine's own error (omo#14538 M1): a synthesized host_unreachable
    // here would route a live-but-cut host down the dead-host path instead of the busy-host wait.
    expect(failure).toBeInstanceOf(Error)
    expect(failure).not.toBeInstanceOf(HostUnavailableError)
    expect((failure as Error).name).toBe("RpcTransportGoneError")
  })

  test("#given a child start whose host dies mid-open #when the start fails #then the runner error names the open_session step and the host socket", async () => {
    // given
    const host = await fakeHost()
    host.withholdReply("open_session")
    const client = hostClient(host)
    const starting = openTaskHostSession({
      client,
      spec: childSpec(),
      sessionPath: "/tmp/sessions/mid-start.jsonl",
    }).catch((error: unknown) => error)
    await host.waitForCommand("open_session")

    // when
    host.crash()
    const failure = await starting

    // then
    expect(RunnerError.is(failure)).toBe(true)
    expect(RunnerError.is(failure) ? failure.failure : undefined).toMatchObject({
      kind: "session_unavailable",
      open_step: "open_session",
      host_socket: host.socketPath,
    })
  })
})
