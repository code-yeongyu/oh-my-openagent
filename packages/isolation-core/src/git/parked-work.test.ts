import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runGit } from "./command"
import { parkedWork, readParkedState } from "./parked-work"

const dirs: string[] = []
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

async function repo() {
  const dir = await mkdtemp(join(tmpdir(), "parked-work-"))
  dirs.push(dir)
  const git = async (...args: string[]) => (await runGit(args, { cwd: dir })).stdout.toString().trim()
  const edit = (name: string) => writeFile(join(dir, name), `${name}\n`)
  const commit = async (name: string) => {
    await edit(name)
    await git("add", ".")
    await git("commit", "-m", name)
    return git("rev-parse", "--short=10", "HEAD")
  }
  await git("init", "--initial-branch=main")
  await git("config", "user.email", "fixture@example.com")
  await git("config", "user.name", "Fixture")
  return { dir, git, edit, commit }
}

type Repo = Awaited<ReturnType<typeof repo>>

/** What is named after `child` ran in a repository that already had a stash and a branch of the user's. */
async function left(child: (repo: Repo) => Promise<unknown>): Promise<string[]> {
  const it = await repo()
  await it.commit("seed")
  await it.git("checkout", "-b", "users")
  await it.commit("theirs")
  await it.git("checkout", "main")
  await it.edit("kept")
  await it.git("stash", "push", "--include-untracked")
  const before = await readParkedState(it.dir)
  await child(it)
  return parkedWork(it.dir, before)
}

describe("work a child leaves outside its checkout", () => {
  test("a stash and a branch that were there before are not the child's", async () => {
    expect(await left(async () => {})).toEqual([])
  })

  test("its stash is named, above the user's", async () => {
    expect(
      await left(async (it) => {
        await it.edit("mine")
        await it.git("stash", "push", "--include-untracked")
      }),
    ).toEqual(["stash@{0}"])
  })

  test("a stash it took back is no work left behind", async () => {
    expect(
      await left(async (it) => {
        await it.edit("mine")
        await it.git("stash", "push", "--include-untracked")
        await it.git("stash", "pop")
      }),
    ).toEqual([])
  })

  test("a commit on a new branch, and one it added to the user's branch, are named", async () => {
    expect(
      await left(async (it) => {
        await it.git("checkout", "-b", "topic")
        await it.commit("one")
        await it.git("checkout", "users")
        await it.commit("two")
        await it.git("checkout", "main")
      }),
    ).toEqual(["branch topic", "branch users"])
  })

  test("a commit on a deleted branch, or on none, is named by its id", async () => {
    let ids: string[] = []
    const named = await left(async (it) => {
      await it.git("checkout", "-b", "gone")
      const one = await it.commit("one")
      await it.git("checkout", "main")
      await it.git("branch", "-D", "gone")
      await it.git("checkout", "--detach")
      const two = await it.commit("two")
      await it.git("checkout", "main")
      ids = [`commit ${two}`, `commit ${one}`]
    })
    expect(named).toEqual(ids)
  })

  test("a branch that was merged, cherry-picked, pushed or only pointed at old commits is not named", async () => {
    const remote = await repo()
    await remote.git("config", "receive.denyCurrentBranch", "ignore")
    expect(
      await left(async (it) => {
        await it.git("branch", "old", "users")
        await it.git("checkout", "-b", "merged")
        await it.commit("one")
        await it.git("checkout", "main")
        await it.commit("own")
        await it.git("merge", "--no-ff", "--no-edit", "merged")
        await it.git("checkout", "-b", "picked")
        await it.commit("two")
        await it.git("checkout", "main")
        await it.commit("between")
        await it.git("cherry-pick", "picked")
        await it.git("remote", "add", "origin", remote.dir)
        await it.git("checkout", "-b", "pushed")
        await it.commit("three")
        await it.git("push", "origin", "pushed")
        await it.git("checkout", "main")
      }),
    ).toEqual([])
  })

  test("a commit it replaced or threw away itself is not named", async () => {
    expect(
      await left(async (it) => {
        await it.commit("one")
        await it.git("commit", "--amend", "-m", "better")
        await it.commit("two")
        await it.git("reset", "--soft", "HEAD~2")
        await it.git("commit", "-m", "both")
      }),
    ).toEqual([])
  })

  test("a repository without a commit can be read, and a branch made in it is named", async () => {
    const it = await repo()
    const before = await readParkedState(it.dir)
    expect(await parkedWork(it.dir, before)).toEqual([])
    await it.git("checkout", "-b", "topic")
    await it.commit("one")
    await it.git("checkout", "--orphan", "empty")
    expect(await parkedWork(it.dir, before)).toEqual(["branch topic"])
  })
})
