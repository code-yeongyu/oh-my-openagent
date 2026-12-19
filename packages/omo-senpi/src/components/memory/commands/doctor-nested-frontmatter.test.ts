import { afterEach, expect, test } from "bun:test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"

import { MemoryFakeExtensionAPI } from "../memory.test-support"
import { removeTree } from "../../../../../../test-support/remove-tree"
import { fakeCommandContext, fakeDeps, invoke, seededRepo, tempIdentity, type FakeDeps } from "./commands.test-support"
import { registerDoctorCommand } from "./doctor"

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => removeTree(dir, { maxRetries: 10, retryDelay: 200 })))
})

const SEEDS = [{ relativePath: "system/persona.md", content: "---\ndescription: Persona\n---\nseeded persona\n" }]

const outer = (body: string, description = "outer") => `---\ndescription: ${description}\n---\n${body}`
const nested = (outerDescription = "outer", innerDescription = "inner") =>
  outer(`---\ndescription: ${innerDescription}\n---\n`, outerDescription)

async function harness(options: { readonly deps?: Partial<FakeDeps> } = {}) {
  const { root, identity } = await tempIdentity()
  tempDirs.push(root)
  await seededRepo(identity, SEEDS)
  const deps = fakeDeps(identity, options.deps)
  const pi = new MemoryFakeExtensionAPI()
  registerDoctorCommand(pi, deps)
  return { identity, pi, ctx: fakeCommandContext() }
}

async function write(repo: string, path: string, content: string): Promise<void> {
  await mkdir(dirname(join(repo, path)), { recursive: true })
  await writeFile(join(repo, path), content)
}

test("#given a possible nested frontmatter header #when doctor runs #then one advisory replaces the false-clean audit line", async () => {
  const { identity, pi, ctx } = await harness()
  await write(identity.identityPaths.repo, "reference/a.md", nested())

  const text = await invoke(pi, "doctor", "", ctx)

  expect(text).toContain("[warn] frontmatter:nested: 1 possible nested frontmatter file: reference/a.md")
  expect(text).not.toContain("[ok] audit: no structural issues")
  expect(text).toContain("[ok] audit: no audit-report issues; nested frontmatter advisory below")
  expect(text).toContain("[ok] frontmatter: 2 outer frontmatter headers valid; nested advisory below")
  expect(ctx.ui.notifications.at(-1)?.level).toBe("warning")
})

test("#given a clean corpus #when doctor runs #then the existing clean line is unchanged and no advisory is added", async () => {
  const { pi, ctx } = await harness()

  const text = await invoke(pi, "doctor", "", ctx)

  expect(text).toContain("[ok] audit: no structural issues")
  expect(text).toContain("[ok] frontmatter: 1 memory file valid")
  expect(text).not.toContain("frontmatter:nested")
})

test("#given an outer header with no second header #when doctor runs with --fix #then it is not a nested advisory and the stub is unchanged", async () => {
  const { identity, pi, ctx } = await harness({ deps: { reflectionLockFix: async () => ["stub lock reaped"] } })
  const path = join(identity.identityPaths.repo, "reference/stub.md")
  await write(identity.identityPaths.repo, "reference/stub.md", outer(""))
  const before = await readFile(path)

  const text = await invoke(pi, "doctor", "--fix", ctx)

  expect(text).toContain("[fix] stub lock reaped")
  expect(text).toContain("[ok] audit: no structural issues")
  expect(text).toContain("[ok] frontmatter: 2 memory files valid")
  expect(text).not.toContain("frontmatter:nested")
  expect(await readFile(path)).toEqual(before)
})

test("#given a valid named skill #when doctor runs #then the skill repair leaves it byte-identical", async () => {
  const { identity, pi, ctx } = await harness()
  const path = join(identity.identityPaths.repo, "skills/example/SKILL.md")
  await write(
    identity.identityPaths.repo,
    "skills/example/SKILL.md",
    "---\nname: example\ndescription: Example skill\n---\n---\ndescription: Nested skill header\n---\nbody\n",
  )
  const before = await readFile(path)

  const report = JSON.parse(await invoke(pi, "doctor", "--json", ctx))

  expect(report.skills).toEqual({ scanned: 1, repaired: 0 })
  expect(report.checks.find((check: { name: string }) => check.name === "frontmatter:nested")?.detail).toContain(
    "skills/example/SKILL.md",
  )
  expect(await readFile(path)).toEqual(before)
})

test("#given long, secret-like and boundary-surrogate real paths #when doctor runs with JSON #then samples stay bounded, redacted, control-safe and preserve the emoji", async () => {
  const { identity, pi, ctx } = await harness()
  const longPath = `reference/${"a".repeat(140)}.md`
  const emojiPath = `reference/${"a".repeat(109)}😀tail.md`
  const secretPath = "notes/token=abc123456\u2028.md"
  for (const [index, path] of [longPath, emojiPath, secretPath].entries()) {
    await write(identity.identityPaths.repo, path, `${nested()}\nunique-${index}\n`)
  }

  const text = await invoke(pi, "doctor", "--json", ctx)
  const report = JSON.parse(text)
  const advisory = report.checks.find((check: { name: string }) => check.name === "frontmatter:nested")

  expect(advisory.detail).toContain("3 possible nested frontmatter files")
  expect(advisory.detail).not.toContain("abc123456")
  expect(advisory.detail).toContain("😀")
  expect(advisory.detail).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/)
  const samples = advisory.detail.split(": ")[1]?.split("; ") ?? []
  expect(samples).toHaveLength(3)
  for (const sample of samples) expect(Array.from(sample).length).toBeLessThanOrEqual(120)
  const emojiSample = samples.find((sample: string) => sample.includes("😀"))
  expect(emojiSample).toBeDefined()
  expect(Array.from(emojiSample ?? "")).toHaveLength(120)
})

test("#given four possible nested files #when doctor runs with JSON #then the warning is bounded and does not leak descriptions", async () => {
  const { identity, pi, ctx } = await harness()
  for (const name of ["a", "b", "c", "d"]) {
    await write(
      identity.identityPaths.repo,
      `reference/${name}.md`,
      `${nested("OUTER-SECRET", "INNER-SECRET")}\nunique-${name}\n`,
    )
  }

  const text = await invoke(pi, "doctor", "--json", ctx)
  const report = JSON.parse(text)
  const advisory = report.checks.find((check: { name: string }) => check.name === "frontmatter:nested")

  expect(advisory.level).toBe("warn")
  expect(advisory.detail).toContain("4 possible nested frontmatter files")
  expect(advisory.detail).toContain("+1 more")
  expect(advisory.detail.match(/reference\/[a-d]\.md/g)).toHaveLength(3)
  expect(text).not.toContain("OUTER-SECRET")
  expect(text).not.toContain("INNER-SECRET")
  expect(report.audit.issues).toEqual([])
  expect(report.checks.find((check: { name: string }) => check.name === "frontmatter").detail).toBe(
    "5 outer frontmatter headers valid; nested advisory below",
  )
  expect(report.level).toBe("warn")
  expect(ctx.ui.notifications.at(-1)?.message).toBe(text)
})

test("#given nested frontmatter and --fix #when doctor runs #then the reflection-lock fix runs and the memory file is unchanged", async () => {
  const { identity, pi, ctx } = await harness({
    deps: { reflectionLockFix: async () => ["stale reflection lock reaped"] },
  })
  const path = join(identity.identityPaths.repo, "reference/a.md")
  await write(identity.identityPaths.repo, "reference/a.md", nested())
  const before = await readFile(path)

  const text = await invoke(pi, "doctor", "--fix", ctx)

  expect(text).toContain("[fix] stale reflection lock reaped")
  expect(text).toContain("[warn] frontmatter:nested")
  expect(await readFile(path)).toEqual(before)
})

test("#given an unrelated frontmatter failure and a nested note #when doctor runs #then the failure is not masked", async () => {
  const { identity, pi, ctx } = await harness()
  await write(identity.identityPaths.repo, "system/bad.md", "missing description\n")
  await write(identity.identityPaths.repo, "notes/n.md", nested())

  const text = await invoke(pi, "doctor", "", ctx)

  expect(text).toContain("[fail] frontmatter")
  expect(text).toContain("[warn] frontmatter:nested")
  expect(text).not.toContain("[ok] audit: no structural issues")
  expect(ctx.ui.notifications.at(-1)?.level).toBe("error")
})
