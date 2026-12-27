import { beforeEach, describe, expect, it, mock } from "bun:test"
import { sweepStaleOmoAgentSessionsWith, sweepTmuxSessionsWith, type SweepDeps } from "./stale-session-sweep"

type SweepFixture = {
  deps: SweepDeps
  candidates: string[]
  killed: string[]
  killSessionMock: ReturnType<typeof mock>
  setCandidates: (sessions: string[]) => void
  setAlive: (predicate: (pid: number) => boolean) => void
}

function createFixture(): SweepFixture {
  const candidates: string[] = []
  const killed: string[] = []
  let aliveCheck: (pid: number) => boolean = () => false

  const killSessionMock = mock(async (sessionName: string): Promise<boolean> => {
    killed.push(sessionName)
    return true
  })

  const deps: SweepDeps = {
    isInsideTmux: () => true,
    getTmuxPath: async () => "tmux",
    listCandidateSessions: async () => [...candidates],
    killSession: killSessionMock,
    processAlive: (pid) => aliveCheck(pid),
    currentPid: 12345,
    log: () => undefined,
  }

  return {
    deps,
    candidates,
    killed,
    killSessionMock,
    setCandidates: (sessions) => {
      candidates.length = 0
      candidates.push(...sessions)
    },
    setAlive: (predicate) => {
      aliveCheck = predicate
    },
  }
}

describe("sweepStaleOmoAgentSessionsWith", () => {
  let fixture: SweepFixture

  beforeEach(() => {
    fixture = createFixture()
  })

  it("#given not inside tmux #when sweep called #then returns 0 without listing", async () => {
    // given
    const deps: SweepDeps = { ...fixture.deps, isInsideTmux: () => false }

    // when
    const result = await sweepStaleOmoAgentSessionsWith(deps)

    // then
    expect(result).toBe(0)
  })

  it("#given tmux not found #when sweep called #then returns 0 without listing", async () => {
    // given
    const deps: SweepDeps = { ...fixture.deps, getTmuxPath: async () => undefined }

    // when
    const result = await sweepStaleOmoAgentSessionsWith(deps)

    // then
    expect(result).toBe(0)
  })

  it("#given candidate list is empty #when sweep called #then returns 0 and does not kill anything", async () => {
    // given
    fixture.setCandidates([])

    // when
    const result = await sweepStaleOmoAgentSessionsWith(fixture.deps)

    // then
    expect(result).toBe(0)
    expect(fixture.killed).toEqual([])
  })

  it("#given listing sessions fails #when stale sweep called #then propagates the error for the manager to retry", async () => {
    // given
    const error = new Error("tmux server is unavailable")
    const deps: SweepDeps = {
      ...fixture.deps,
      listCandidateSessions: async () => {
        throw error
      },
    }

    // when / then
    await expect(sweepStaleOmoAgentSessionsWith(deps)).rejects.toBe(error)
  })

  it("#given sessions with dead PIDs #when sweep called #then each dead session is killed once", async () => {
    // given
    fixture.setCandidates(["omo-agents-99991", "omo-agents-99992"])
    fixture.setAlive(() => false)

    // when
    const result = await sweepStaleOmoAgentSessionsWith(fixture.deps)

    // then
    expect(result).toBe(2)
    expect(fixture.killed).toEqual(["omo-agents-99991", "omo-agents-99992"])
  })

  it("#given suffixed sessions with dead PIDs #when sweep called #then they are also killed", async () => {
    // given
    fixture.setCandidates(["omo-agents-99991-1", "omo-agents-99992-abc123"])
    fixture.setAlive(() => false)

    // when
    const result = await sweepStaleOmoAgentSessionsWith(fixture.deps)

    // then
    expect(result).toBe(2)
    expect(fixture.killed).toEqual(["omo-agents-99991-1", "omo-agents-99992-abc123"])
  })

  it("#given session matches current PID #when sweep called #then it is NOT killed", async () => {
    // given
    fixture.setCandidates([`omo-agents-${fixture.deps.currentPid}`, "omo-agents-99999"])
    fixture.setAlive(() => false)

    // when
    const result = await sweepStaleOmoAgentSessionsWith(fixture.deps)

    // then
    expect(result).toBe(1)
    expect(fixture.killed).toEqual(["omo-agents-99999"])
  })

  it("#given session PID is still alive #when sweep called #then it is NOT killed", async () => {
    // given
    fixture.setCandidates(["omo-agents-88888"])
    fixture.setAlive((pid) => pid === 88888)

    // when
    const result = await sweepStaleOmoAgentSessionsWith(fixture.deps)

    // then
    expect(result).toBe(0)
    expect(fixture.killed).toEqual([])
  })

  it("#given killSession returns false #when sweep called #then session is not counted toward killedCount", async () => {
    // given
    fixture.setCandidates(["omo-agents-55555"])
    fixture.setAlive(() => false)
    fixture.killSessionMock.mockImplementation(async () => false)

    // when
    const result = await sweepStaleOmoAgentSessionsWith(fixture.deps)

    // then
    expect(result).toBe(0)
    expect(fixture.killSessionMock).toHaveBeenCalledTimes(1)
  })

  it("#given non-matching sessions mixed in #when sweep called #then only supported omo-agents session names are considered", async () => {
    // given
    fixture.setCandidates(["main", "omo-agents-99999", "omo-agents-99999-1-2", "other-session", "omo-agents-abc"])
    fixture.setAlive(() => false)

    // when
    const result = await sweepStaleOmoAgentSessionsWith(fixture.deps)

    // then
    expect(result).toBe(1)
    expect(fixture.killed).toEqual(["omo-agents-99999"])
  })
})

describe("sweepTmuxSessionsWith", () => {
  let fixture: SweepFixture

  beforeEach(() => {
    fixture = createFixture()
  })

  it("#given custom predicate for team sessions #when shared sweep called #then only matching sessions are killed", async () => {
    // given
    fixture.setCandidates(["omo-team-A", "omo-team-B", "main", "omo-agents-99999"])

    // when
    const result = await sweepTmuxSessionsWith(fixture.deps, {
      predicate: (sessionName) => sessionName.startsWith("omo-team-"),
    })

    // then
    expect(result).toEqual(["omo-team-A", "omo-team-B"])
    expect(fixture.killed).toEqual(["omo-team-A", "omo-team-B"])
  })

  it("#given listing sessions fails #when generic sweep called #then logs and returns no kills", async () => {
    // given
    const error = new Error("tmux server is unavailable")
    const log = mock(() => undefined)
    const deps: SweepDeps = {
      ...fixture.deps,
      log,
      listCandidateSessions: async () => {
        throw error
      },
    }

    // when
    const result = await sweepTmuxSessionsWith(deps, {})

    // then
    expect(result).toEqual([])
    expect(log).toHaveBeenCalledTimes(1)
  })
})
