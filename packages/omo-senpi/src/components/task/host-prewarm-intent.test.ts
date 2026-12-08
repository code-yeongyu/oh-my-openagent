import { afterEach, describe, expect, test } from "bun:test"

import { world, sockets, removeWorldDirs } from "./host-prewarm.test-support"

afterEach(removeWorldDirs)

const posixPrewarmTest = test.skipIf(process.platform === "win32")

describe("a session warms its child shard on the first delegation intent", () => {
  posixPrewarmTest(
    "#given a Desktop thread session at the default #when it starts and prompts #then nothing is ensured",
    async () => {
      // given
      const w = world({ prewarm: "default", desktopThread: true })

      // when
      await w.sessionStart("root-1")
      await w.prompt("root-1")
      await w.agentStart("root-1")
      await w.settled("root-1")

      // then
      expect(w.ensures).toEqual([])
    },
  )

  posixPrewarmTest(
    "#given a Desktop thread session that prompted #when the model starts streaming a task call #then its shard is ensured and warmed exactly once",
    async () => {
      // given
      const w = world({ prewarm: "default", desktopThread: true })
      await w.sessionStart("root-1")
      await w.prompt("root-1")

      // when
      await w.toolCallStart("root-1", "task")
      await w.settled("root-1")

      // then
      expect(sockets(w.ensures)).toEqual([w.host.shardSocket()])
      expect(w.ensures[0]?.owner?.ownerSessionId).toBe("root-1")
      expect(await w.commandsAt(w.host.shardSocket(), "warm")).toHaveLength(1)
    },
  )

  posixPrewarmTest(
    "#given a Desktop thread session that already warmed on intent #when more task and task_send calls start #then nothing more is ensured or warmed",
    async () => {
      // given
      const w = world({ prewarm: "default", desktopThread: true })
      await w.toolCallStart("root-1", "task")
      await w.settled("root-1")

      // when
      await w.toolCallStart("root-1", "task")
      await w.toolCallStart("root-1", "task_send")
      await w.prompt("root-1")
      await w.settled("root-1")

      // then
      expect(w.ensures).toHaveLength(1)
      expect(await w.commandsAt(w.host.shardSocket(), "warm")).toHaveLength(1)
    },
  )

  posixPrewarmTest(
    "#given a Desktop thread session #when a task_send call starts #then that intent warms the shard too",
    async () => {
      // given
      const w = world({ prewarm: "default", desktopThread: true })

      // when
      await w.toolCallStart("root-1", "task_send")
      await w.settled("root-1")

      // then
      expect(sockets(w.ensures)).toEqual([w.host.shardSocket()])
    },
  )

  posixPrewarmTest(
    "#given a Desktop thread session #when a non-delegating tool call starts #then nothing is ensured",
    async () => {
      // given
      const w = world({ prewarm: "default", desktopThread: true })

      // when
      await w.toolCallStart("root-1", "read")
      await w.toolCallStart("root-1", "task_output")
      await w.settled("root-1")

      // then
      expect(w.ensures).toEqual([])
    },
  )

  posixPrewarmTest(
    "#given a Desktop thread session with the store index unavailable #when a task call starts #then nothing is ensured",
    async () => {
      // given
      const w = world({ prewarm: "default", desktopThread: true, storeIndex: "unavailable" })

      // when
      await w.toolCallStart("root-1", "task")
      await w.settled("root-1")

      // then
      expect(w.ensures).toEqual([])
      expect(w.host.notices.list()).toEqual([])
    },
  )

  for (const delegation of ["task", "task_send"] as const) {
    posixPrewarmTest(
      `#given a terminal session at the default that prompted #when the model starts streaming a ${delegation} call #then the prompt ensured nothing and the call ensures and warms its shard exactly once (#15558)`,
      async () => {
        // given
        const w = world({ prewarm: "default" })
        await w.sessionStart("root-1")
        await w.prompt("root-1")
        await w.agentStart("root-1")
        await w.toolCallStart("root-1", "read")
        await w.settled("root-1")
        const beforeDelegation = w.ensures.length

        // when
        await w.toolCallStart("root-1", delegation)
        await w.toolCallStart("root-1", delegation)
        await w.settled("root-1")

        // then
        expect(beforeDelegation).toBe(0)
        expect(sockets(w.ensures)).toEqual([w.host.shardSocket()])
        expect(w.ensures[0]?.owner?.ownerSessionId).toBe("root-1")
        expect(await w.commandsAt(w.host.shardSocket(), "warm")).toHaveLength(1)
      },
    )
  }

  posixPrewarmTest(
    "#given a terminal session with first-turn set #when a task call starts before its first prompt reaches the host #then the prompt warms, the tool call does not",
    async () => {
      // given
      const w = world({ prewarm: "first-turn" })
      await w.sessionStart("root-1")

      // when
      await w.toolCallStart("root-1", "task")
      const afterToolCall = w.ensures.length
      await w.prompt("root-1")
      await w.settled("root-1")

      // then
      expect(afterToolCall).toBe(0)
      expect(sockets(w.ensures)).toEqual([w.host.shardSocket()])
    },
  )

  posixPrewarmTest(
    "#given a Desktop thread session with first-turn set #when it prompts and then a task call starts #then the prompt ensures nothing and the call warms its shard",
    async () => {
      // given
      const w = world({ prewarm: "first-turn", desktopThread: true })
      await w.sessionStart("root-1")
      await w.prompt("root-1")
      await w.agentStart("root-1")
      await w.settled("root-1")
      const afterPrompt = w.ensures.length

      // when
      await w.toolCallStart("root-1", "task")
      await w.settled("root-1")

      // then
      expect(afterPrompt).toBe(0)
      expect(sockets(w.ensures)).toEqual([w.host.shardSocket()])
    },
  )

  test("#given a Desktop thread session with the pre-warm off #when a task call starts #then nothing is ensured", async () => {
    // given
    const w = world({ prewarm: "off", desktopThread: true })

    // when
    await w.toolCallStart("root-1", "task")
    await w.settled("root-1")

    // then
    expect(w.ensures).toEqual([])
  })
})
