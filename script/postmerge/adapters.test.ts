/// <reference types="bun-types" />

import { afterAll, describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createGitHeads } from "./git-heads.ts"
import { statusArgs } from "./github.ts"
import { createInstaboxBoxes, parseSteps, type UniboxBox } from "./instabox-boxes.ts"
import { emptyState, enqueueLanded } from "./queue.ts"
import { createStateFile, parseState } from "./state-file.ts"

const scratch = mkdtempSync(join(tmpdir(), "omo-postmerge-test-"))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

describe("linux-suite steps file", () => {
  test("#given hard and soft failures #when parsed #then only hard failures fail the head and DONE ends the run", () => {
    const steps = [
      "install rc=0 secs=55",
      "lint rc=1 secs=4",
      "published install smoke rc=1 secs=9 soft",
      "DONE head=abc failed=1",
      "",
    ]
    expect(parseSteps(steps.join("\n"))).toEqual({ done: true, failed: ["lint"], count: 3 })
    expect(parseSteps("install rc=0 secs=55\n").done).toBe(false)
  })
})

describe("instabox boxes", () => {
  test("#given a box someone paused mid-run #when polled #then it is resumed and the run reads as running, not lost", async () => {
    let suspended = true
    let resumes = 0
    const box: UniboxBox = {
      async exec(command) {
        if (suspended) throw Object.assign(new Error("machine is suspended; start it first"), { kind: "wrong_state" })
        return { exitCode: 0, stdout: command.startsWith("cat") ? "install rc=0 secs=1\n" : "", stderr: "" }
      },
      async resume() {
        resumes += 1
        suspended = false
      },
      files: { write: async () => undefined },
      release: async () => undefined,
    }
    const boxes = createInstaboxBoxes({
      ub: { boxes: { claim: async () => box, get: async () => ({ delete: async () => undefined }) } },
      snapshot: "s",
      runnerScript: "",
      leaseSeconds: 3600,
      now: () => 0,
      onPaidStart: () => {},
    })
    expect(await boxes.poll("omo-postmerge-1", { sha: "e".repeat(40), part: 2, parts: 3 })).toEqual({ kind: "running" })
    expect(resumes).toBe(1)
  })

  // Reporting contract (r3 LEAD): every box the watcher had to create is a paid start and is counted; waking a
  // paused box is free and is not.
  test("#given one missing and one paused box #when each is claimed #then only the created one counts as a paid start", async () => {
    const existing = new Set(["omo-postmerge-1"])
    const box: UniboxBox = {
      exec: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      resume: async () => undefined,
      files: { write: async () => undefined },
      release: async () => undefined,
    }
    const paid: string[] = []
    const boxes = createInstaboxBoxes({
      ub: {
        boxes: {
          claim: async (name) => {
            existing.add(name)
            return box
          },
          get: async (name) => {
            if (!existing.has(name)) throw Object.assign(new Error(`no box ${name}`), { kind: "not_found" })
            return { delete: async () => undefined }
          },
        },
      },
      snapshot: "s",
      runnerScript: "",
      leaseSeconds: 3600,
      now: () => 0,
      onPaidStart: (name) => paid.push(name),
    })
    const target = { sha: "e".repeat(40), part: 1, parts: 1 }
    await boxes.poll("omo-postmerge-1", target)
    await boxes.poll("omo-postmerge-2", target)
    expect(paid).toEqual(["omo-postmerge-2"])
  })

  // Never-skip contract (#15542): a box that stops answering must not hold its head pending until the run timeout;
  // after 10 minutes unreachable the run counts as lost (the watcher queues the part again). The box is never deleted:
  // a create spends the account's daily start quota, a resume does not (InstaBox limits).
  test("#given a box that stays unreachable #when polled past ten minutes #then the run is lost and the box is kept", async () => {
    let now = 0
    const deleted: string[] = []
    const box: UniboxBox = {
      exec: async () => {
        throw Object.assign(new Error("machine unreachable"), { kind: "unreachable" })
      },
      resume: async () => undefined,
      files: { write: async () => undefined },
      release: async () => undefined,
    }
    const boxes = createInstaboxBoxes({
      ub: { boxes: { claim: async () => box, get: async (name) => ({ delete: async () => void deleted.push(name) }) } },
      snapshot: "s",
      runnerScript: "",
      leaseSeconds: 3600,
      now: () => now,
      onPaidStart: () => {},
    })
    const target = { sha: "e".repeat(40), part: 1, parts: 3 }
    await expect(boxes.poll("omo-postmerge-1", target)).rejects.toMatchObject({ kind: "unreachable" })
    now = 9 * 60_000
    await expect(boxes.poll("omo-postmerge-1", target)).rejects.toMatchObject({ kind: "unreachable" })
    expect(deleted).toEqual([])
    now = 10 * 60_000
    expect(await boxes.poll("omo-postmerge-1", target)).toEqual({ kind: "lost" })
    expect(deleted).toEqual([])
  })
})

describe("watcher state file", () => {
  test("#given a saved state #when loaded again #then it round-trips, and a corrupt file is an error, not an empty queue", async () => {
    const path = join(scratch, "state", "state.json")
    const store = createStateFile(path, 3)
    expect(await store.load()).toEqual(emptyState(3))
    const state = enqueueLanded(emptyState(3), "b".repeat(40), ["a".repeat(40), "b".repeat(40)], 5)
    expect(state.queue).toHaveLength(6)
    await store.save(state)
    expect(await store.load()).toEqual(state)
    writeFileSync(path, JSON.stringify({ ...state, queue: [1] }))
    await expect(store.load()).rejects.toThrow("does not hold a watcher state")
    expect(() => parseState("{")).toThrow()
  })
})

describe("commit status request", () => {
  test("#given a finished head #when posted #then gh gets the dev-postmerge/linux context, a 140-char description and no token", () => {
    const args = statusArgs("code-yeongyu/oh-my-openagent", {
      sha: "c".repeat(40),
      state: "failure",
      description: "x".repeat(200),
      targetUrl: "https://gist.github.com/abc",
    })
    expect(args.slice(0, 4)).toEqual([
      "api",
      "--method",
      "POST",
      `repos/code-yeongyu/oh-my-openagent/statuses/${"c".repeat(40)}`,
    ])
    expect(args).toContain("context=dev-postmerge/linux")
    expect(args).toContain(`description=${"x".repeat(140)}`)
    expect(args).toContain("target_url=https://gist.github.com/abc")
    expect(args.some((arg) => /token|authorization/i.test(arg))).toBe(false)
  })
})

describe("dev heads from git", () => {
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim()

  test("#given two merges between reads #when listing landed heads #then both are returned oldest first, once", async () => {
    const origin = join(scratch, "origin")
    git(scratch, "init", "-q", "-b", "dev", origin)
    git(origin, "commit", "-q", "--allow-empty", "-m", "base")
    const base = git(origin, "rev-parse", "HEAD")
    const landed: string[] = []
    for (const name of ["one", "two"]) {
      git(origin, "checkout", "-q", "-b", name, base)
      git(origin, "commit", "-q", "--allow-empty", "-m", name)
      git(origin, "checkout", "-q", "dev")
      git(origin, "merge", "-q", "--no-ff", "-m", `merge ${name}`, name)
      landed.push(git(origin, "rev-parse", "HEAD"))
    }
    const stateDir = join(scratch, "watcher")
    const heads = createGitHeads({ remote: origin, branch: "dev", stateDir })

    expect(await heads.landedSince(null)).toEqual({ head: landed[1] ?? "", landed: [landed[1] ?? ""] })
    expect(await heads.landedSince(base)).toEqual({ head: landed[1] ?? "", landed })
    expect(await heads.landedSince(landed[1] ?? "")).toEqual({ head: landed[1] ?? "", landed: [] })

    writeFileSync(join(stateDir, "requests"), `${"d".repeat(40)}\nnot-a-sha\n`)
    expect(await heads.takeRequests()).toEqual(["d".repeat(40)])
    expect(await heads.takeRequests()).toEqual(["d".repeat(40)])
    await heads.ackRequests()
    expect(await heads.takeRequests()).toEqual([])
  })
})
