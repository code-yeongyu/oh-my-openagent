/// <reference types="bun-types" />

import { afterEach, describe, expect, mock, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

import { TeamModeConfigSchema } from "../config"
import type { TeamModeConfig } from "../config"
import type { TeamSessionContext } from "../session-client"
import { getInboxDir, resolveBaseDir } from "../team-registry/paths"
import type { TeamSpec } from "../types"
import { resumeAllTeams } from "./resume"
import { createRuntimeState, loadRuntimeState, saveRuntimeState, transitionRuntimeState } from "./store"

async function createTemporaryBaseDir(): Promise<string> {
  return await mkdtemp(path.join(tmpdir(), "team-mode-resume-"))
}

function createConfig(baseDir: string): TeamModeConfig {
  return TeamModeConfigSchema.parse({
    base_dir: baseDir,
    max_members: 6,
    max_parallel_members: 3,
    max_messages_per_run: 200,
    max_wall_clock_minutes: 45,
    max_member_turns: 50,
  })
}

function createSpec(name = `team-${randomUUID().slice(0, 8)}`): TeamSpec {
  return {
    version: 1,
    name,
    createdAt: Date.now(),
    leadAgentId: "lead",
    members: [
      {
        kind: "subagent_type",
        name: "lead",
        subagent_type: "sisyphus",
        backendType: "in-process",
        isActive: true,
        color: "red",
      },
      {
        kind: "category",
        name: "worker",
        category: "deep",
        prompt: "implement task",
        backendType: "in-process",
        isActive: true,
        color: "blue",
      },
    ],
  }
}

function createSpecWithTwoWorkers(name = `team-${randomUUID().slice(0, 8)}`): TeamSpec {
  return {
    version: 1,
    name,
    createdAt: Date.now(),
    leadAgentId: "lead",
    members: [
      {
        kind: "subagent_type",
        name: "lead",
        subagent_type: "sisyphus",
        backendType: "in-process",
        isActive: true,
        color: "red",
      },
      {
        kind: "category",
        name: "worker-a",
        category: "deep",
        prompt: "implement task",
        backendType: "in-process",
        isActive: true,
        color: "blue",
      },
      {
        kind: "category",
        name: "worker-b",
        category: "deep",
        prompt: "implement task",
        backendType: "in-process",
        isActive: true,
        color: "green",
      },
    ],
  }
}

function getErrorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return undefined
  }

  return typeof error.code === "string" ? error.code : undefined
}

type SessionGetMock = (input: { path: { id: string } }) => Promise<unknown>
type SessionMessagesMock = (input: { path: { id: string } }) => Promise<unknown>

function createTeamSessionContext(
  directory: string,
  sessionGet: SessionGetMock = mock(async () => ({ data: null })),
  sessionMessages?: SessionMessagesMock,
): TeamSessionContext {
  return {
    client: {
      session: {
        get: sessionGet,
        ...(sessionMessages ? { messages: sessionMessages } : {}),
      },
    } as TeamSessionContext["client"],
    manager: {} as TeamSessionContext["manager"],
    directory,
  }
}

describe("resumeAllTeams", () => {
  const temporaryDirectories: string[] = []

  afterEach(async () => {
    await Promise.all(
      temporaryDirectories.splice(0).map(async (directoryPath) => {
        await rm(directoryPath, { recursive: true, force: true })
      }),
    )
    mock.restore()
  })

  test("marks stuck creating teams failed after reload recovery", async () => {
    // given
    const baseDir = await createTemporaryBaseDir()
    temporaryDirectories.push(baseDir)
    const config = createConfig(baseDir)
    const runtimeState = await createRuntimeState(createSpec(), "ses_lead", "user", config)
    const worktreePath = path.join(baseDir, "worktrees", runtimeState.teamRunId, "worker")
    const worktreeCreated = await mkdir(worktreePath, { recursive: true })
    await saveRuntimeState(
      {
        ...runtimeState,
        createdAt: Date.now() - 40 * 60 * 1000,
        members: runtimeState.members.map((member) =>
          member.name === "worker" ? { ...member, worktreePath, worktreeCreated } : member,
        ),
      },
      config,
    )

    // when
    const report = await resumeAllTeams(createTeamSessionContext(baseDir), config)
    const persistedState = await loadRuntimeState(runtimeState.teamRunId, config)

    // then
    expect(persistedState.status).toBe("failed")
    expect(report).toEqual({
      resumed: 0,
      marked_failed: 1,
      marked_orphaned: 0,
      cleaned: 0,
      errors: [],
    })
    let statError: NodeJS.ErrnoException | null = null
    try {
      await stat(worktreePath)
    } catch (error) {
      statError = error as NodeJS.ErrnoException
    }
    expect(statError?.code).toBe("ENOENT")
  })

  test("#given an interrupted team whose member works in the user's own directory #when teams are recovered #then its files stay (#18263)", async () => {
    // given
    const baseDir = await createTemporaryBaseDir()
    temporaryDirectories.push(baseDir)
    const config = createConfig(baseDir)
    const own = path.join(baseDir, "user-checkout")
    await mkdir(own)
    await writeFile(path.join(own, "work.txt"), "unpushed work")
    for (const status of ["creating", "deleting"] as const) {
      const runtimeState = await createRuntimeState(createSpec(), "ses_lead", "user", config)
      await saveRuntimeState(
        {
          ...runtimeState,
          status,
          createdAt: Date.now() - 40 * 60 * 1000,
          members: runtimeState.members.map((member) =>
            member.name === "worker" ? { ...member, worktreePath: own } : member,
          ),
        },
        config,
      )
    }

    // when
    const report = await resumeAllTeams(createTeamSessionContext(baseDir), config)

    // then
    expect(report).toMatchObject({ marked_failed: 1, cleaned: 1, errors: [] })
    expect(await readFile(path.join(own, "work.txt"), "utf8")).toBe("unpushed work")
  })

  test("#given a file took the place of a member's directory #when teams are recovered #then the file stays", async () => {
    // given
    const baseDir = await createTemporaryBaseDir()
    temporaryDirectories.push(baseDir)
    const config = createConfig(baseDir)
    for (const status of ["creating", "deleting"] as const) {
      const worktreePath = path.join(baseDir, status) + path.sep + "."
      const worktreeCreated = await mkdir(worktreePath, { recursive: true })
      await rm(path.join(baseDir, status), { recursive: true })
      await writeFile(path.join(baseDir, status), "somebody's file")
      const runtimeState = await createRuntimeState(createSpec(), "ses_lead", "user", config)
      await saveRuntimeState(
        {
          ...runtimeState,
          status,
          createdAt: Date.now() - 40 * 60 * 1000,
          members: runtimeState.members.map((member) =>
            member.name === "worker" ? { ...member, worktreePath, worktreeCreated } : member,
          ),
        },
        config,
      )
    }

    // when
    const report = await resumeAllTeams(createTeamSessionContext(baseDir), config)

    // then
    expect(report).toMatchObject({ marked_failed: 1, cleaned: 1, errors: [] })
    for (const status of ["creating", "deleting"])
      expect(await readFile(path.join(baseDir, status), "utf8")).toBe("somebody's file")
  })

  test("#given a member's directory or its made parent was replaced by another #when teams are recovered #then the others stay", async () => {
    // given
    const baseDir = await createTemporaryBaseDir()
    temporaryDirectories.push(baseDir)
    const config = createConfig(baseDir)
    for (const status of ["creating", "deleting"] as const) {
      const direct = path.join(baseDir, status) + path.sep + "."
      const directCreated = await mkdir(direct, { recursive: true })
      await writeFile(path.join(baseDir, status, "note.txt"), "somebody's work")
      const nested = path.join(baseDir, status + "-wt", "a")
      const nestedCreated = await mkdir(nested, { recursive: true })
      await rm(nested, { recursive: true })
      const runtimeState = await createRuntimeState(createSpec(), "ses_lead", "user", config)
      const [first, ...rest] = runtimeState.members
      if (first === undefined) throw new Error("the team has no member")
      await saveRuntimeState(
        {
          ...runtimeState,
          status,
          createdAt: Date.now() - 40 * 60 * 1000,
          members: [
            { ...first, worktreePath: nested, worktreeCreated: nestedCreated },
            ...rest.map((member) => ({ ...member, worktreePath: direct, worktreeCreated: directCreated })),
          ],
        },
        config,
      )
    }

    // when
    const report = await resumeAllTeams(createTeamSessionContext(baseDir), config)

    // then
    expect(report).toMatchObject({ marked_failed: 1, cleaned: 1, errors: [] })
    for (const status of ["creating", "deleting"]) {
      expect(await readFile(path.join(baseDir, status, "note.txt"), "utf8")).toBe("somebody's work")
      expect((await stat(path.join(baseDir, status + "-wt"))).isDirectory()).toBe(true)
    }
  })

  test("leaves fresh creating teams pending during reload recovery", async () => {
    // given
    const baseDir = await createTemporaryBaseDir()
    temporaryDirectories.push(baseDir)
    const config = createConfig(baseDir)
    const runtimeState = await createRuntimeState(createSpec(), "ses_lead", "user", config)

    // when
    const report = await resumeAllTeams(createTeamSessionContext(baseDir), config)
    const persistedState = await loadRuntimeState(runtimeState.teamRunId, config)

    // then
    expect(persistedState.status).toBe("creating")
    expect(report).toEqual({
      resumed: 0,
      marked_failed: 0,
      marked_orphaned: 0,
      cleaned: 0,
      errors: [],
    })
  })

  test("marks active teams orphaned when lead session no longer exists", async () => {
    // given
    const baseDir = await createTemporaryBaseDir()
    temporaryDirectories.push(baseDir)
    const config = createConfig(baseDir)
    const runtimeState = await createRuntimeState(createSpec(), "ses_dead", "project", config)
    await transitionRuntimeState(
      runtimeState.teamRunId,
      (currentRuntimeState) => ({
        ...currentRuntimeState,
        status: "active",
      }),
      config,
    )
    const sessionGet = mock(async () => {
      throw Object.assign(new Error("session not found"), { status: 404 })
    })

    // when
    const report = await resumeAllTeams(createTeamSessionContext(baseDir, sessionGet), config)
    const persistedState = await loadRuntimeState(runtimeState.teamRunId, config)

    // then
    expect(sessionGet).toHaveBeenCalledTimes(1)
    expect(persistedState.status).toBe("orphaned")
    expect(report).toEqual({
      resumed: 0,
      marked_failed: 0,
      marked_orphaned: 1,
      cleaned: 0,
      errors: [],
    })
  })

  test("preserves active teams when lead session is still alive", async () => {
    // given
    const baseDir = await createTemporaryBaseDir()
    temporaryDirectories.push(baseDir)
    const config = createConfig(baseDir)
    const runtimeState = await createRuntimeState(createSpec(), "ses_alive", "user", config)
    await transitionRuntimeState(
      runtimeState.teamRunId,
      (currentRuntimeState) => ({
        ...currentRuntimeState,
        status: "active",
      }),
      config,
    )
    const sessionGet = mock(async () => ({ data: { id: "ses_alive" } }))

    // when
    const report = await resumeAllTeams(createTeamSessionContext(baseDir, sessionGet), config)
    const persistedState = await loadRuntimeState(runtimeState.teamRunId, config)

    // then
    expect(sessionGet).toHaveBeenCalledTimes(1)
    expect(persistedState.status).toBe("active")
    expect(report).toEqual({
      resumed: 1,
      marked_failed: 0,
      marked_orphaned: 0,
      cleaned: 0,
      errors: [],
    })
  })

  test("marks dead worker members errored while keeping the team active", async () => {
    // given
    const baseDir = await createTemporaryBaseDir()
    temporaryDirectories.push(baseDir)
    const config = createConfig(baseDir)
    const runtimeState = await createRuntimeState(createSpecWithTwoWorkers(), "ses_alive_lead", "user", config)
    await transitionRuntimeState(
      runtimeState.teamRunId,
      (currentRuntimeState) => ({
        ...currentRuntimeState,
        status: "active",
        leadSessionId: "ses_alive_lead",
        members: currentRuntimeState.members.map((member) => {
          if (member.name === "lead") return { ...member, sessionId: "ses_alive_lead", status: "running" as const }
          if (member.name === "worker-a") return { ...member, sessionId: "ses_dead_a", status: "running" as const }
          if (member.name === "worker-b") return { ...member, sessionId: "ses_alive_b", status: "running" as const }
          return member
        }),
      }),
      config,
    )
    const sessionGet = mock(async ({ path }: { path: { id: string } }) => {
      if (path.id === "ses_alive_lead" || path.id === "ses_alive_b") return { data: { id: path.id } }
      throw Object.assign(new Error("session not found"), { status: 404 })
    })

    // when
    const report = await resumeAllTeams(createTeamSessionContext(baseDir, sessionGet), config)
    const persistedState = await loadRuntimeState(runtimeState.teamRunId, config)

    // then
    expect(persistedState.status).toBe("active")
    const workerA = persistedState.members.find((member) => member.name === "worker-a")
    const workerB = persistedState.members.find((member) => member.name === "worker-b")
    expect(workerA?.status).toBe("errored")
    expect(workerA?.sessionId).toBeUndefined()
    expect(workerB?.status).toBe("running")
    expect(workerB?.sessionId).toBe("ses_alive_b")
    expect(report.resumed).toBe(1)
    expect(report.marked_orphaned).toBe(0)
  })

  test("reclaims stale .delivering-* reservations on resume of an active team", async () => {
    // given
    const baseDir = await createTemporaryBaseDir()
    temporaryDirectories.push(baseDir)
    const config = createConfig(baseDir)
    const runtimeState = await createRuntimeState(createSpec(), "ses_alive", "user", config)
    await transitionRuntimeState(
      runtimeState.teamRunId,
      (currentRuntimeState) => ({
        ...currentRuntimeState,
        status: "active",
      }),
      config,
    )
    const workerInbox = getInboxDir(resolveBaseDir(config), runtimeState.teamRunId, "worker")
    await mkdir(workerInbox, { recursive: true, mode: 0o700 })
    const strandedMessageId = randomUUID()
    const strandedPath = path.join(workerInbox, `.delivering-${strandedMessageId}.json`)
    await writeFile(
      strandedPath,
      JSON.stringify({
        version: 1,
        messageId: strandedMessageId,
        from: "lead",
        to: "worker",
        kind: "message",
        body: "stranded",
        timestamp: Date.now(),
      }),
    )
    const ancientMtime = new Date(Date.now() - 60 * 60 * 1000)
    await utimes(strandedPath, ancientMtime, ancientMtime)
    const sessionGet = mock(async () => ({ data: { id: "ses_alive" } }))

    // when
    await resumeAllTeams(createTeamSessionContext(baseDir, sessionGet), config)

    // then
    const entries = await readdir(workerInbox)
    expect(entries).toContain(`${strandedMessageId}.json`)
    expect(entries).not.toContain(`.delivering-${strandedMessageId}.json`)
  })

  test("#given reclaimed stale reservation is still pending but absent from session history #when active team resumes #then pending state is cleared for mailbox injection", async () => {
    // given
    const baseDir = await createTemporaryBaseDir()
    temporaryDirectories.push(baseDir)
    const config = createConfig(baseDir)
    const runtimeState = await createRuntimeState(createSpec(), "ses_alive_lead", "user", config)
    const workerMessageId = randomUUID()
    await transitionRuntimeState(
      runtimeState.teamRunId,
      (currentRuntimeState) => ({
        ...currentRuntimeState,
        status: "active",
        leadSessionId: "ses_alive_lead",
        members: currentRuntimeState.members.map((member) => {
          if (member.name === "lead") return { ...member, sessionId: "ses_alive_lead", status: "running" as const }
          return {
            ...member,
            sessionId: "ses_worker",
            status: "running" as const,
            pendingInjectedMessageIds: [workerMessageId],
          }
        }),
      }),
      config,
    )
    const workerInbox = getInboxDir(resolveBaseDir(config), runtimeState.teamRunId, "worker")
    await mkdir(workerInbox, { recursive: true, mode: 0o700 })
    const reservedPath = path.join(workerInbox, `.delivering-${workerMessageId}.json`)
    await writeFile(
      reservedPath,
      JSON.stringify({
        version: 1,
        messageId: workerMessageId,
        from: "lead",
        to: "worker",
        kind: "message",
        body: "retry after restart",
        timestamp: Date.now(),
      }),
    )
    const ancientMtime = new Date(Date.now() - 60 * 60 * 1000)
    await utimes(reservedPath, ancientMtime, ancientMtime)
    const sessionGet = mock(async () => ({ data: { id: "alive" } }))
    const sessionMessages = mock(async () => ({ data: [] }))

    // when
    await resumeAllTeams(createTeamSessionContext(baseDir, sessionGet, sessionMessages), config)

    // then
    const entries = await readdir(workerInbox)
    expect(entries).toContain(`${workerMessageId}.json`)
    expect(entries).not.toContain(`.delivering-${workerMessageId}.json`)

    const persistedState = await loadRuntimeState(runtimeState.teamRunId, config)
    const worker = persistedState.members.find((member) => member.name === "worker")
    expect(worker?.pendingInjectedMessageIds).toEqual([])
  })

  test("#given accepted live delivery lost its pending mark #when stale reservation is reclaimed #then resume removes the hidden reservation without losing the message", async () => {
    // given
    const baseDir = await createTemporaryBaseDir()
    temporaryDirectories.push(baseDir)
    const config = createConfig(baseDir)
    const runtimeState = await createRuntimeState(createSpec(), "ses_alive_lead", "user", config)
    const workerMessageId = randomUUID()
    await transitionRuntimeState(
      runtimeState.teamRunId,
      (currentRuntimeState) => ({
        ...currentRuntimeState,
        status: "active",
        leadSessionId: "ses_alive_lead",
        members: currentRuntimeState.members.map((member) => {
          if (member.name === "lead") return { ...member, sessionId: "ses_alive_lead", status: "running" as const }
          return {
            ...member,
            sessionId: "ses_worker",
            status: "running" as const,
            pendingInjectedMessageIds: [],
          }
        }),
      }),
      config,
    )
    const workerInbox = getInboxDir(resolveBaseDir(config), runtimeState.teamRunId, "worker")
    await mkdir(workerInbox, { recursive: true, mode: 0o700 })
    const reservedPath = path.join(workerInbox, `.delivering-${workerMessageId}.json`)
    await writeFile(
      reservedPath,
      JSON.stringify({
        version: 1,
        messageId: workerMessageId,
        from: "lead",
        to: "worker",
        kind: "message",
        body: "already accepted",
        timestamp: Date.now(),
      }),
    )
    const ancientMtime = new Date(Date.now() - 60 * 60 * 1000)
    await utimes(reservedPath, ancientMtime, ancientMtime)
    const sessionGet: SessionGetMock = async () => ({ data: { id: "alive" } })
    const sessionMessages: SessionMessagesMock = async () => ({
      data: [
        {
          info: { role: "user" },
          parts: [
            {
              type: "text",
              text: `<peer_message from="lead" messageId="${workerMessageId}" kind="message">already accepted</peer_message>`,
            },
          ],
        },
      ],
    })

    // when
    await resumeAllTeams(createTeamSessionContext(baseDir, sessionGet, sessionMessages), config)

    // then
    const entries = await readdir(workerInbox)
    expect(entries).not.toContain(`.delivering-${workerMessageId}.json`)
    if (entries.includes("processed")) {
      const processedEntries = await readdir(path.join(workerInbox, "processed"))
      expect(processedEntries).toContain(`${workerMessageId}.json`)
    } else {
      expect(entries).toContain(`${workerMessageId}.json`)
    }
  })

  test("leaves fresh .delivering-* reservations in place on resume", async () => {
    // given
    const baseDir = await createTemporaryBaseDir()
    temporaryDirectories.push(baseDir)
    const config = createConfig(baseDir)
    const runtimeState = await createRuntimeState(createSpec(), "ses_alive", "user", config)
    await transitionRuntimeState(
      runtimeState.teamRunId,
      (currentRuntimeState) => ({
        ...currentRuntimeState,
        status: "active",
      }),
      config,
    )
    const workerInbox = getInboxDir(resolveBaseDir(config), runtimeState.teamRunId, "worker")
    await mkdir(workerInbox, { recursive: true, mode: 0o700 })
    const freshMessageId = randomUUID()
    const freshPath = path.join(workerInbox, `.delivering-${freshMessageId}.json`)
    await writeFile(freshPath, "{}")
    const sessionGet = mock(async () => ({ data: { id: "ses_alive" } }))

    // when
    await resumeAllTeams(createTeamSessionContext(baseDir, sessionGet), config)

    // then
    const entries = await readdir(workerInbox)
    expect(entries).toContain(`.delivering-${freshMessageId}.json`)
    expect(entries).not.toContain(`${freshMessageId}.json`)
  })

  test("orphans active teams when every worker session has died", async () => {
    // given
    const baseDir = await createTemporaryBaseDir()
    temporaryDirectories.push(baseDir)
    const config = createConfig(baseDir)
    const runtimeState = await createRuntimeState(createSpec(), "ses_alive_lead", "user", config)
    await transitionRuntimeState(
      runtimeState.teamRunId,
      (currentRuntimeState) => ({
        ...currentRuntimeState,
        status: "active",
        leadSessionId: "ses_alive_lead",
        members: currentRuntimeState.members.map((member) => {
          if (member.name === "lead") return { ...member, sessionId: "ses_alive_lead", status: "running" as const }
          return { ...member, sessionId: "ses_dead_worker", status: "running" as const }
        }),
      }),
      config,
    )
    const sessionGet = mock(async ({ path }: { path: { id: string } }) => {
      if (path.id === "ses_alive_lead") return { data: { id: path.id } }
      throw Object.assign(new Error("session not found"), { status: 404 })
    })

    // when
    const report = await resumeAllTeams(createTeamSessionContext(baseDir, sessionGet), config)
    const persistedState = await loadRuntimeState(runtimeState.teamRunId, config)

    // then
    expect(persistedState.status).toBe("orphaned")
    const worker = persistedState.members.find((member) => member.name === "worker")
    expect(worker?.status).toBe("errored")
    expect(worker?.sessionId).toBeUndefined()
    expect(report.resumed).toBe(0)
    expect(report.marked_orphaned).toBe(1)
  })

  test("orphans active teams on a second resume after one worker was already errored and the last live worker just died", async () => {
    // given
    const baseDir = await createTemporaryBaseDir()
    temporaryDirectories.push(baseDir)
    const config = createConfig(baseDir)
    const runtimeState = await createRuntimeState(createSpecWithTwoWorkers(), "ses_alive_lead", "user", config)
    await transitionRuntimeState(
      runtimeState.teamRunId,
      (currentRuntimeState) => ({
        ...currentRuntimeState,
        status: "active",
        leadSessionId: "ses_alive_lead",
        members: currentRuntimeState.members.map((member) => {
          if (member.name === "lead") return { ...member, sessionId: "ses_alive_lead", status: "running" as const }
          if (member.name === "worker-a") return { ...member, sessionId: undefined, status: "errored" as const }
          return { ...member, sessionId: "ses_dead_b", status: "running" as const }
        }),
      }),
      config,
    )
    const sessionGet = mock(async ({ path }: { path: { id: string } }) => {
      if (path.id === "ses_alive_lead") return { data: { id: path.id } }
      throw Object.assign(new Error("session not found"), { status: 404 })
    })

    // when
    const report = await resumeAllTeams(createTeamSessionContext(baseDir, sessionGet), config)
    const persistedState = await loadRuntimeState(runtimeState.teamRunId, config)

    // then
    expect(persistedState.status).toBe("orphaned")
    const workerA = persistedState.members.find((member) => member.name === "worker-a")
    const workerB = persistedState.members.find((member) => member.name === "worker-b")
    expect(workerA?.status).toBe("errored")
    expect(workerB?.status).toBe("errored")
    expect(workerB?.sessionId).toBeUndefined()
    expect(report.resumed).toBe(0)
    expect(report.marked_orphaned).toBe(1)
  })

  test("finishes deleting teams and removes the runtime directory", async () => {
    // given
    const baseDir = await createTemporaryBaseDir()
    temporaryDirectories.push(baseDir)
    const config = createConfig(baseDir)
    const runtimeState = await createRuntimeState(createSpec(), "ses_lead", "user", config)
    await transitionRuntimeState(
      runtimeState.teamRunId,
      (currentRuntimeState) => ({
        ...currentRuntimeState,
        status: "active",
      }),
      config,
    )
    await transitionRuntimeState(
      runtimeState.teamRunId,
      (currentRuntimeState) => ({
        ...currentRuntimeState,
        status: "deleting",
      }),
      config,
    )
    const worktreePath = path.join(baseDir, "worktrees", runtimeState.teamRunId, "worker")
    const worktreeCreated = await mkdir(worktreePath, { recursive: true })
    await saveRuntimeState(
      {
        ...(await loadRuntimeState(runtimeState.teamRunId, config)),
        members: runtimeState.members.map((member) =>
          member.name === "worker" ? { ...member, worktreePath, worktreeCreated } : member,
        ),
      },
      config,
    )

    // when
    const report = await resumeAllTeams(createTeamSessionContext(baseDir), config)

    // then
    expect(report).toEqual({
      resumed: 0,
      marked_failed: 0,
      marked_orphaned: 0,
      cleaned: 1,
      errors: [],
    })
    let runtimeStatErrorCode: string | undefined
    try {
      await loadRuntimeState(runtimeState.teamRunId, config)
    } catch (error) {
      runtimeStatErrorCode = getErrorCode(error)
    }
    expect(runtimeStatErrorCode).toBe("ENOENT")

    let worktreeStatErrorCode: string | undefined
    try {
      await stat(worktreePath)
    } catch (error) {
      worktreeStatErrorCode = getErrorCode(error)
    }
    expect(worktreeStatErrorCode).toBe("ENOENT")
  })
})
