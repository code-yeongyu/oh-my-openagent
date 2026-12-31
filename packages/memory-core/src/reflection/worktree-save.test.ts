import { afterEach, expect, spyOn, test } from "bun:test"
import { chmodSync, closeSync, existsSync, openSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import * as fs from "../fs/resilient"
import { cleanupLinkFixtures, git, put, read } from "./completion-links.test-support"
import { a, b, z, before, after, setup, saved } from "./worktree-save.test-support"
import { probeReflectionIntegration } from "./worktree-integration"

afterEach(cleanupLinkFixtures)
test("#given an interrupted rename #when a real sync commits another note #then a copy exists on disk before claiming integration", async () => {
  const { root, tree, run, sync, validated } = await setup("rename")
  const stopped = () => {
    if (!existsSync(join(root, a))) throw new Error("interrupted")
  }
  await expect(run({ afterPublicationWrite: stopped })).rejects.toThrow("interrupted")
  await sync()
  const result = await run()
  const probe = await probeReflectionIntegration(tree, {
    mode: "auto",
    runId: "run-1",
    validatedTipSha: validated.tipSha,
  })
  expect([a, z].some((p) => existsSync(join(root, p)) && readFileSync(join(root, p), "utf8") === before)).toBe(true)
  if (result.outcome === "merged" || probe.status === "integrated") {
    expect(await read(root, z)).toBe(before)
    expect(await git(root, "status", "--porcelain")).toBe("")
  }
  expect(await read(root, "reference/synced.md")).toContain("Unrelated sync.")
})

test("#given an interrupted install #when a person removes the other copy #then recovery never takes the last sentence", async () => {
  const { root, run } = await setup()
  const marker = join(root, ".git", "omo-reflection-publication")
  await expect(
    run({
      afterPublicationWrite() {
        if (existsSync(marker) && readFileSync(marker, "utf8").includes("\ninstall")) throw new Error("interrupted")
      },
    }),
  ).rejects.toThrow("interrupted")
  await put(root, b, after)
  const result = await run()
  expect(await read(root, a)).toBe(before)
  expect(await read(root, b)).toBe(after)
  expect(result.outcome).not.toBe("merged")
})

for (const kind of ["dream", "reflection"] as const) {
  test(
    "#given a clean CRLF checkout #when publishing a " + kind + " #then use Git's checkout representation",
    async () => {
      const { root, run } = await setup("append", kind, true)
      expect((await run()).outcome).toBe("merged")
      expect(await read(root, a)).toBe((before + "Extra.\n").replaceAll("\n", "\r\n"))
      expect(await git(root, "status", "--porcelain")).toBe("")
    },
  )
}

test("#given a private note #when replacing it #then retain the original permissions", async () => {
  const { root, run } = await setup()
  const file = join(root, a)
  chmodSync(file, 0o600)
  const mode = statSync(file).mode
  expect((await run()).outcome).toBe("merged")
  expect(statSync(file).mode).toBe(mode)
})

for (const op of ["cut", "delete"] as const) {
  for (const style of ["in-place", "rename"] as const) {
    test("#given a last-moment " + style + " save #when publishing a " + op + " #then no save disappears", async () => {
      const { root, run } = await setup(op)
      const file = join(root, a)
      const fd = style === "in-place" ? openSync(file, "r+") : undefined
      const mine = "My last-moment note"
      let called = false
      function save() {
        if (called) return
        called = true
        if (fd !== undefined) writeFileSync(fd, mine)
        else {
          writeFileSync(file + ".editor", mine)
          renameSync(file + ".editor", file)
        }
      }
      const move = fs.rename,
        remove = fs.unlink
      const moveSpy = spyOn(fs, "rename").mockImplementation(async (from, to, admit) => {
        if (String(from) === file && admit)
          return move(from, to, (begin) =>
            admit(async () => {
              save()
              await begin()
            }),
          )
        if (String(from) === file || String(to) === file) save()
        return move(from, to, admit)
      })
      const removeSpy = spyOn(fs, "unlink").mockImplementation(async (path) => {
        if (String(path) === file) save()
        return remove(path)
      })
      try {
        await run()
      } finally {
        moveSpy.mockRestore()
        removeSpy.mockRestore()
        if (fd !== undefined) closeSync(fd)
      }
      expect(called).toBe(true)
      expect(saved(root, mine)).toBe(true)
    })
  }
}
test("#given an editor that still has the old file open #when saving after a successful replacement #then its bytes remain in a retained file", async () => {
  const { root, run } = await setup()
  const fd = openSync(join(root, a), "r+")
  try {
    expect((await run()).outcome).toBe("merged")
    writeFileSync(fd, "An edit after completion")
  } finally {
    closeSync(fd)
  }
  expect(saved(root, "An edit after completion")).toBe(true)
})

test("#given a receipt #when the published file is missing #then neither ancestry nor the receipt proves integration", async () => {
  const { tree, root, run, validated } = await setup()
  expect((await run()).outcome).toBe("merged")
  await fs.unlink(join(root, a))
  const result = await probeReflectionIntegration(tree, {
    mode: "auto",
    runId: "run-1",
    validatedTipSha: validated.tipSha,
  })
  expect(result.status).toBe("not_integrated")
})

test("#given a Windows sharing violation #when the editor saves before the retry #then verify again on each attempt", async () => {
  const { root, run } = await setup()
  const file = join(root, a)
  const move = fs.rename
  const { renameWithContentionRetry } = await import("../fs/rename-contention")
  let calls = 0
  const spy = spyOn(fs, "rename").mockImplementation(async (from, to, admit) => {
    if (String(from) !== file && String(to) !== file) return move(from, to, admit)
    return renameWithContentionRetry(from, to, {
      platform: "win32",
      admit,
      rename: async (source, target) => {
        if (!calls++) throw Object.assign(new Error("busy"), { code: "EBUSY" })
        return move(source, target)
      },
      sleep: async () => {
        writeFileSync(file, "Saved during contention")
      },
    })
  })
  try {
    await run()
  } finally {
    spy.mockRestore()
  }
  expect(calls).toBeGreaterThan(0)
  expect(await read(root, a)).toBe("Saved during contention")
})

test("#given an interrupted removal with no later edits #when reopened twice #then recovery cannot start the removal again", async () => {
  const { root, run } = await setup()
  const marker = join(root, ".git", "omo-reflection-publication")
  await expect(
    run({
      afterPublicationWrite() {
        if (existsSync(marker) && readFileSync(marker, "utf8").includes("\ninstall")) throw new Error("interrupted")
      },
    }),
  ).rejects.toThrow("interrupted")
  for (let i = 0; i < 2; i++) {
    expect((await run()).outcome).not.toBe("merged")
    expect(await read(root, a)).toBe(before)
  }
})

test("#given a restricted note #when renamed #then preserve its permissions", async () => {
  const { root, run } = await setup("rename")
  chmodSync(join(root, a), 0o640)
  const mode = statSync(join(root, a)).mode
  expect((await run()).outcome).toBe("merged")
  expect(statSync(join(root, z)).mode).toBe(mode)
})

test("#given a v4 rename interrupted before adding its destination #when sync advanced HEAD #then recovery offers the original without replaying the removal", async () => {
  const { root, run, sync } = await setup("rename")
  const marker = join(root, ".git", "omo-reflection-publication")
  await expect(
    run({
      afterPublicationWrite() {
        if (!existsSync(marker)) return
        const text = readFileSync(marker, "utf8")
        if (!text.includes("\ninstall")) return
        writeFileSync(marker, text.split("\n").slice(0, 2).join("\n") + "\ninstall")
        throw new Error("v4 stopped")
      },
    }),
  ).rejects.toThrow("v4 stopped")
  await fs.unlink(join(root, a))
  await sync()
  expect((await run()).outcome).not.toBe("merged")
  expect(await read(root, a)).toBe(before)
  expect(await read(root, "reference/synced.md")).toContain("Unrelated sync.")
})

test("#given a Git clean and smudge filter #when the raw checkout differs from its blob #then compare and publish through that filter", async () => {
  const { root, run } = await setup("append")
  await git(root, "config", "filter.note.clean", "sed 's/Visible/Friday/g'")
  await git(root, "config", "filter.note.smudge", "sed 's/Friday/Visible/g'")
  await put(root, ".git/info/attributes", "*.md filter=note\n")
  await fs.unlink(join(root, a))
  await git(root, "checkout-index", "-u", "--", a)
  expect(await read(root, a)).toBe(before.replace("Friday", "Visible"))
  expect(await git(root, "status", "--porcelain")).toBe("")
  expect((await run()).outcome).toBe("merged")
  expect(await read(root, a)).toBe(before.replace("Friday", "Visible") + "Extra.\n")
  expect(await git(root, "status", "--porcelain")).toBe("")
})

test("#given a file hidden from Git's dirty check #when the receipt survives but the working file does not #then do not report integration", async () => {
  const { root, run, tree, validated } = await setup()
  expect((await run()).outcome).toBe("merged")
  await git(root, "update-index", "--assume-unchanged", a)
  await fs.unlink(join(root, a))
  expect(await git(root, "status", "--porcelain")).toBe("")
  const result = await probeReflectionIntegration(tree, {
    mode: "auto",
    runId: "run-1",
    validatedTipSha: validated.tipSha,
  })
  expect(result.status).toBe("not_integrated")
})

test("#given another interruption while refusing an installation #when the other note looks clean again #then do not resume the cut", async () => {
  const { root, run } = await setup()
  const marker = join(root, ".git", "omo-reflection-publication")
  await expect(
    run({
      afterPublicationWrite() {
        if (!existsSync(join(root, a)) || readFileSync(join(root, a), "utf8") !== before)
          throw new Error("cut interrupted")
      },
    }),
  ).rejects.toThrow("cut interrupted")
  await put(root, b, after)
  await expect(
    run({
      afterPublicationWrite() {
        if (existsSync(marker)) throw new Error("refusal interrupted")
      },
    }),
  ).rejects.toThrow("refusal interrupted")
  await put(root, b, before)
  expect((await run()).outcome).not.toBe("merged")
  expect(await read(root, a)).toBe(before)
  expect(await git(root, "status", "--porcelain")).toBe("")
})
