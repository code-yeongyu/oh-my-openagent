import { expect, test } from "bun:test"
import { join } from "node:path"
import { mkdir, symlink, writeFile } from "node:fs/promises"
import { memory, repoWith } from "../compile/compile.test-support"
import { auditMemoryRepo } from "./audit"

const SECOND = "---\ndescription: inner record\n---\n"
const WITH_SECOND = (description = "outer") => memory(description, `\n${SECOND}`)

async function pathsFound(content: (path: string) => string): Promise<string[]> {
  const { dir } = await repoWith([])
  for (const path of [
    "notes/direct.md",
    "notes/sub/nested.md",
    "memory/notes/legacy.md",
    "reference/home.md",
    "skills/example/SKILL.md",
  ]) {
    await mkdir(join(dir, path.slice(0, path.lastIndexOf("/"))), { recursive: true })
    await writeFile(join(dir, path), content(path))
  }
  const found: string[] = []
  await auditMemoryRepo(dir, { onNestedFrontmatter: (path) => found.push(path) })
  return found
}

test("#given ordinary and legacy notes plus content homes #when audited with the opt-in #then each path is reported once", async () => {
  expect(await pathsFound(() => WITH_SECOND())).toEqual([
    "memory/notes/legacy.md",
    "notes/direct.md",
    "notes/sub/nested.md",
    "reference/home.md",
    "skills/example/SKILL.md",
  ])
})

test("#given the opt-in omitted #when audited #then no nested detection runs and the report is unchanged", async () => {
  const { dir } = await repoWith([{ relativePath: "notes/n.md", content: WITH_SECOND() }])
  const defaultReport = await auditMemoryRepo(dir)
  const found: string[] = []
  const opted = await auditMemoryRepo(dir, { onNestedFrontmatter: (path) => found.push(path) })
  expect(found).toEqual(["notes/n.md"])
  expect(opted.issues).toEqual(defaultReport.issues)
  expect(opted.counts).toEqual(defaultReport.counts)
  expect(opted.version).toBe(defaultReport.version)
})

test("#given CRLF, EOF and provenance-first headers #when audited with the opt-in #then all are reported", async () => {
  const { dir } = await repoWith([
    {
      relativePath: "notes/crlf.md",
      content:
        '---\r\ndescription: outer\r\n---\r\n\r\n---\r\nprovenance: "agent suggestion"\r\ndescription: inner\r\n---',
    },
  ])
  const found: string[] = []
  await auditMemoryRepo(dir, { onNestedFrontmatter: (path) => found.push(path) })
  expect(found).toEqual(["notes/crlf.md"])
})

test("#given whitespace-only blank lines before a column-zero inner opener #when audited #then the note is reported", async () => {
  const { dir } = await repoWith([
    { relativePath: "notes/spaces.md", content: memory("outer", "\n \n\t\n---\ndescription: inner\n---\n") },
  ])
  const found: string[] = []
  await auditMemoryRepo(dir, { onNestedFrontmatter: (path) => found.push(path) })
  expect(found).toEqual(["notes/spaces.md"])
})

test("#given bare-CR line endings #when audited with the opt-in #then it is not a nested header", async () => {
  const { dir } = await repoWith([
    {
      relativePath: "notes/cr-only.md",
      content: "---\rdescription: outer\r---\r\r---\rdescription: inner\r---\r",
    },
  ])
  const found: string[] = []
  await auditMemoryRepo(dir, { onNestedFrontmatter: (path) => found.push(path) })
  expect(found).toEqual([])
})

test("#given a valid inner header closed by a non-exact fence #when audited #then it is not a nested header", async () => {
  const { dir } = await repoWith([
    { relativePath: "notes/inner-close-foo.md", content: memory("outer", "---\ndescription: inner\n---foo\n") },
    { relativePath: "notes/inner-close-four.md", content: memory("outer", "---\ndescription: inner\n----\n") },
    { relativePath: "notes/inner-close-space.md", content: memory("outer", "---\ndescription: inner\n--- \n") },
    {
      relativePath: "notes/inner-close-foo-then-exact.md",
      content: memory("outer", "---\ndescription: inner\n---foo\n\ntext\n---\n"),
    },
    {
      relativePath: "notes/inner-close-four-then-exact.md",
      content: memory("outer", "---\ndescription: inner\n----\n\ntext\n---\n"),
    },
  ])
  const found: string[] = []
  await auditMemoryRepo(dir, { onNestedFrontmatter: (path) => found.push(path) })
  expect(found).toEqual([])
})

test("#given an invalid outer close that permissively splits before an inner header #when audited #then it is not a nested header", async () => {
  const { dir } = await repoWith([
    {
      relativePath: "notes/outer-close-foo.md",
      content: "---\ndescription: outer\n---foo\n\n---\ndescription: inner\n---\n",
    },
    {
      relativePath: "notes/outer-close-four.md",
      content: "---\ndescription: outer\n----\n\n---\ndescription: inner\n---\n",
    },
    {
      relativePath: "notes/outer-close-six.md",
      content: "---\ndescription: outer\n------\ndescription: inner\n---\n",
    },
    {
      relativePath: "notes/outer-close-space.md",
      content: "---\ndescription: outer\n--- \n\n---\ndescription: inner\n---\n",
    },
  ])
  const found: string[] = []
  await auditMemoryRepo(dir, { onNestedFrontmatter: (path) => found.push(path) })
  expect(found).toEqual([])
})

test("#given whitespace-only blank lines before an indented inner opener #when audited #then it is not a nested header", async () => {
  const { dir } = await repoWith([
    {
      relativePath: "notes/indented-after-blank.md",
      content: memory("outer", "\n \n  ---\ndescription: inner\n---\n"),
    },
  ])
  const found: string[] = []
  await auditMemoryRepo(dir, { onNestedFrontmatter: (path) => found.push(path) })
  expect(found).toEqual([])
})

test("#given root, support, orphan, non-note and malformed bodies #when audited with the opt-in #then none is reported", async () => {
  const { dir } = await repoWith([
    { relativePath: "ARCHIVE.md", content: WITH_SECOND() },
    { relativePath: "README.md", content: WITH_SECOND() },
    { relativePath: "scratch/orphan.md", content: WITH_SECOND() },
    { relativePath: "notes-support/help.md", content: WITH_SECOND() },
    { relativePath: "skills/example/references/help.md", content: WITH_SECOND() },
    { relativePath: "notes/no-outer.md", content: SECOND },
    { relativePath: "notes/foo.md", content: memory("outer", "---foo\ndescription: inner\n---\n") },
    { relativePath: "notes/unclosed.md", content: memory("outer", "---\ndescription: inner\n") },
    { relativePath: "notes/no-description.md", content: memory("outer", "---\ntitle: inner\n---\n") },
    { relativePath: "notes/indented.md", content: memory("outer", "  ---\ndescription: inner\n---\n") },
    { relativePath: "notes/fenced.md", content: memory("outer", "```\n---\ndescription: inner\n---\n```\n") },
    { relativePath: "notes/rule.md", content: memory("outer", "---\nprose\n---\n") },
    { relativePath: "notes/later.md", content: memory("outer", "text\n\n---\ndescription: inner\n---\n") },
    { relativePath: "notes/stub.md", content: memory("outer", "") },
    { relativePath: "notes/blank.md", content: memory("outer", "\n\n") },
  ])
  const defaultReport = await auditMemoryRepo(dir)
  const found: string[] = []
  const report = await auditMemoryRepo(dir, { onNestedFrontmatter: (path) => found.push(path) })
  expect(found).toEqual([])
  expect(report.issues).toEqual(defaultReport.issues)
  expect(report.counts).toEqual(defaultReport.counts)
  expect(report.counts.frontmatter_invalid).toBe(0)
})

test("#given a repeated second header #when audited with the opt-in #then the file is reported once", async () => {
  const { dir } = await repoWith([
    {
      relativePath: "notes/two.md",
      content: memory("outer", `${SECOND}\n---\ndescription: third\n---\n`),
    },
  ])
  const found: string[] = []
  await auditMemoryRepo(dir, { onNestedFrontmatter: (path) => found.push(path) })
  expect(found).toEqual(["notes/two.md"])
})

test("#given a large ordinary note #when audited with the opt-in #then it stays silent", async () => {
  const { dir } = await repoWith([{ relativePath: "notes/large.md", content: memory("outer", "x".repeat(1_000_000)) }])
  const found: string[] = []
  await auditMemoryRepo(dir, { onNestedFrontmatter: (path) => found.push(path) })
  expect(found).toEqual([])
})

test("#given symlinked and excluded paths #when audited with the opt-in #then they never report", async () => {
  const { dir } = await repoWith([{ relativePath: "notes/n.md", content: WITH_SECOND() }])
  await symlink(join(dir, "notes/n.md"), join(dir, "notes/note-link.md"))
  await mkdir(join(dir, ".tmp"), { recursive: true })
  await writeFile(join(dir, ".tmp/hidden.md"), WITH_SECOND())
  await mkdir(join(dir, ".git"), { recursive: true })
  await writeFile(join(dir, ".git/hidden.md"), WITH_SECOND())
  const found: string[] = []
  await auditMemoryRepo(dir, { onNestedFrontmatter: (path) => found.push(path) })
  expect(found).toEqual(["notes/n.md"])
})

test("#given a literal-backslash orphan path on Linux #when audited #then it is not in nested scope", async () => {
  if (process.platform !== "linux") return
  const { dir } = await repoWith([])
  await writeFile(join(dir, "reference\\orphan.md"), WITH_SECOND())
  const found: string[] = []
  await auditMemoryRepo(dir, { onNestedFrontmatter: (path) => found.push(path) })
  expect(found).toEqual([])
})
