import { afterEach, describe, expect, it } from "bun:test"
import { realpathSync } from "node:fs"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { decideCommand } from "../agreements/decide"
import { line } from "../agreements/ops"
import { AGREEMENTS_PATH } from "../agreements/types"
import { parseAgreementsLedger, sortAgreements } from "../agreements/format"
import { parseMemoryFile } from "../memfs"
import { GitMemoryRepo } from "../git"
import { removeTree } from "../../../../test-support/remove-tree"
import { MemoryBlockCache } from "./cache"
import { compileMemoryBlockAtRevision } from "./compile"

const COMPILED_ITEM = /^- \[([^\]]+)\] \[([^\]]+)\] \[[^\]\d]*(\d+)\](?: ([A-Z-]+):)? (.+)$/

function compiledAgreementItems(section: string) {
  return section
    .split("\n")
    .filter((line) => line.startsWith("- ["))
    .map((line) => {
      const match = COMPILED_ITEM.exec(line)
      if (
        match === null ||
        match[1] === undefined ||
        match[2] === undefined ||
        match[3] === undefined ||
        match[5] === undefined
      ) {
        throw new Error(`unparsed compiled agreement line: ${line}`)
      }
      return {
        scope: match[1],
        by: match[2],
        n: Number(match[3]),
        flagged: match[4] === "NEEDS-HUMAN",
        text: match[5],
      }
    })
}

const LEDGER = [
  "---",
  "description: Agreements",
  "---",
  "",
  "- [project] Run bun test before claiming done. <!-- id: 7b1d000000; by: agent; n: 1; since: 2026-10-20; last: 2026-10-20; status: active -->",
  "- [global] Never filter the message monitor output. <!-- id: 3f9a1c0b2e; by: human; n: 3; since: 2026-10-14; last: 2026-10-21; status: needs-human -->",
  `<!-- agreement-event: ${"a".repeat(64)} -->`,
  "",
].join("\n")
const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => removeTree(root, { maxRetries: 10, retryDelay: 200 })))
})

async function repoWith(files: Record<string, string>) {
  const root = realpathSync.native(await mkdtemp(join(tmpdir(), "compile-agreements-")))
  roots.push(root)
  const repo = new GitMemoryRepo({ dir: join(root, "memory"), agentId: "agent-one" })
  await repo.init({ seedFiles: Object.entries(files).map(([relativePath, content]) => ({ relativePath, content })) })
  return repo
}

describe("compiled memory block: the <agreements> section (prompt-byte contract)", () => {
  it("#given a committed ledger #when compiled #then one <agreements> section sits between </self> and <memory>, human first, with counts and the flag, and no raw ledger node in <memory>", async () => {
    // given
    const repo = await repoWith({
      "system/persona.md": "---\ndescription: Persona\n---\n\nI am careful.\n",
      "system/human.md": "---\ndescription: Human\n---\n\nThe person.\n",
      [AGREEMENTS_PATH]: LEDGER,
    })

    // when
    const block = await compileMemoryBlockAtRevision(repo, await repo.head(), { agentId: "agent-one" })

    // then
    const selfEnd = block.indexOf("\n</self>\n")
    const open = block.indexOf("\n<agreements>\n")
    const memory = block.indexOf("\n<memory>\n")
    expect(selfEnd).toBeGreaterThan(-1)
    expect(open).toBeGreaterThan(selfEnd)
    expect(memory).toBeGreaterThan(open)
    expect(block.split("<agreements>")).toHaveLength(2)
    const section = block.slice(open, block.indexOf("</agreements>"))
    const ledger = parseAgreementsLedger(parseMemoryFile(LEDGER).body)
    expect(compiledAgreementItems(section)).toEqual(
      sortAgreements(ledger.items).map((item) => ({
        scope: item.scope,
        by: item.by,
        n: item.n,
        flagged: item.status === "needs-human",
        text: item.text,
      })),
    )
    expect(block).not.toContain("<!-- id:")
    expect(block).not.toContain("<!-- agreement-event:")
    expect(block).not.toContain("a".repeat(64))
  })

  it("reads the full count for a compiled agreement with a two-digit count", async () => {
    // given
    const repo = await repoWith({ [AGREEMENTS_PATH]: LEDGER.replace("n: 3;", "n: 12;") })

    // when
    const block = await compileMemoryBlockAtRevision(repo, await repo.head(), { agentId: "agent-one" })

    // then
    expect(compiledAgreementItems(block).find((item) => item.flagged)?.n).toBe(12)
  })

  it("a malformed event receipt is diagnosed without preventing memory compilation", async () => {
    const malformed = "<!-- agreement-event: damaged -->"
    const content = `${LEDGER}\n${malformed}\n`
    const repo = await repoWith({ [AGREEMENTS_PATH]: content })

    const parsed = parseAgreementsLedger(parseMemoryFile(content).body)
    const block = await compileMemoryBlockAtRevision(repo, await repo.head(), { agentId: "agent-one" })

    expect(parsed.diagnostics).toHaveLength(1)
    expect(parsed.unparsed).toEqual([malformed])
    expect(parsed.items).toHaveLength(2)
    expect(block).toContain("<agreements>")
    expect(block).not.toContain(malformed)
  })

  it("#given an unchanged revision #when compiled twice #then the bytes are identical", async () => {
    // given
    const repo = await repoWith({ [AGREEMENTS_PATH]: LEDGER })
    const head = await repo.head()

    // when
    const first = await compileMemoryBlockAtRevision(repo, head, { agentId: "agent-one" })
    const second = await compileMemoryBlockAtRevision(repo, head, { agentId: "agent-one" })

    // then
    expect(second).toBe(first)
  })
})

it("omits the operation log and preserves literal words around controls", async () => {
  // given
  const repo = await repoWith({
    "agreements.ops": '{"op":"unknown","text":"unlisted marker"}\n',
    [AGREEMENTS_PATH]:
      "---\ndescription: Rules\n---\n- [project] Do \x1b[Not send\n- [global] \x1b]0;Never \x07delete \x1b[31mdata\x1b[0m\n",
  })
  // when
  const block = await compileMemoryBlockAtRevision(repo, await repo.head(), { agentId: "agent-one" })
  // then
  expect(block).not.toContain("agreements.ops")
  expect(block).not.toContain("unlisted marker")
  expect(
    compiledAgreementItems(block)
      .map((item) => item.text)
      .sort(),
  ).toEqual(["Do [Not send", "]0;Never delete data"])
})

it("uses the log over a stale picture and keys flags by the reading threshold", async () => {
  // given
  const id = "3f9a1c0b2e"
  const rule = { op: "retire", t: Date.parse("2026-11-01"), id, by: "human", text: "Retired", scope: "global" }
  const repo = await repoWith({ [AGREEMENTS_PATH]: LEDGER, "agreements.ops": JSON.stringify(rule) + "\n" })
  const cache = new MemoryBlockCache()
  // when
  const low = await cache.compile(repo, "template", { agentId: "agent-one", agreementThreshold: 1 })
  const high = await cache.compile(repo, "template", { agentId: "agent-one", agreementThreshold: 2 })
  // then
  expect(compiledAgreementItems(low)).toEqual([expect.objectContaining({ n: 1, flagged: true })])
  expect(compiledAgreementItems(high)).toEqual([expect.objectContaining({ n: 1, flagged: false })])
})

it("keeps the live rule and flag when a breach pushes a legacy count beyond the picture parser's range", async () => {
  // given
  const id = "123456789a"
  const text = "Review every publish"
  const ops = [
    { op: "seen", t: 0, id, by: "human", text, scope: "global", n: Number.MAX_SAFE_INTEGER },
    { op: "breach", t: 1, key: "message", id, base: 1_000_000 },
  ]
  const repo = await repoWith({ "agreements.ops": ops.map((op) => JSON.stringify(op)).join("\n") + "\n" })
  // when
  const block = await new MemoryBlockCache().compile(repo, "template", { agentId: "agent-one" })
  // then
  expect(compiledAgreementItems(block)).toEqual([expect.objectContaining({ text, flagged: true, n: 1_000_000 })])
})

it("removes each ended row at its instant with one revision and one cache", async () => {
  // given
  const ends = ["2028-02-29", "2028-03-01T01:00:00+00:00"]
  const text = ends.map((end, i) => "Check " + i + " [until " + end + "]")
  const log =
    text
      .map((text, i) => JSON.stringify({ op: "add", t: 0, id: String(i).repeat(10), text, scope: "global" }))
      .join("\n") + "\n"
  const repo = await repoWith({ "agreements.ops": log })
  const cache = new MemoryBlockCache()
  const midnight = Date.parse("2028-03-01T00:00:00Z")
  const at = async (now: number) =>
    compiledAgreementItems(await cache.compile(repo, "template", { agentId: "agent-one" }, undefined, now)).map(
      (row) => row.text,
    )
  // when / then
  expect(await at(midnight - 1)).toEqual(text)
  expect(await at(midnight)).toEqual(text.slice(1))
  expect(await at(midnight + 3600000)).toEqual([])
  expect(await at(midnight - 1)).toEqual(text)
})

it("3b a failed agreement read warns once and does not cache the degraded block", async () => {
  // given
  const repo = await repoWith({ [AGREEMENTS_PATH]: LEDGER })
  const read = repo.pathState.readBlobBytes.bind(repo.pathState)
  repo.pathState.readBlobBytes = async () => {
    throw Error("blob unavailable")
  }
  const cache = new MemoryBlockCache()
  const prompt = () => cache.compile(repo, "template", { agentId: "agent-one" })
  // when
  const degraded = await prompt()
  repo.pathState.readBlobBytes = read
  const recovered = await prompt()
  // then
  expect(degraded).toContain("Working agreements could not be read this turn.")
  expect(compiledAgreementItems(recovered).length).toBeGreaterThan(0)
})

it.each(["", "ends:[],", "ends:[],rulesVersion:-1,"])(
  "an outdated projection (%s) degrades without persisting a block",
  async (extra) => {
    // given
    const repo = await repoWith({
      [AGREEMENTS_PATH]:
        '---\ndescription: Rules\n---\n- [global] Stop [about "docs"] <!-- id: 1c520b6155 -->\n- [global] Stop [about "docs!"] <!-- id: 1c520b6155 -->\n',
      "agreements.ops":
        ["docs", "docs!"]
          .map((target, i) =>
            JSON.stringify({
              op: "add",
              t: 1,
              id: String(i).repeat(10),
              text: `Check [about "${target}"]`,
              scope: "global",
            }),
          )
          .join("\n") + "\n",
      "system/persona.md": "---\ndescription: Persona\n---\nFixture persona\n",
    })
    // Isolate the stale module from every other projection test.
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `
 Bun.plugin({name:"old-projection",setup(build){
 build.module("#memory-external-projection",()=>({loader:"object",exports:{
 readAgreementProjection:async(repo,revision,threshold=3)=>{
 const log=(await repo.lsTreeBlobs(revision)).find(row=>row.path==="agreements.ops").oid
 const key=JSON.stringify([repo.dir,log,null,threshold])
 globalThis[Symbol.for("omo.memory.agreements.blobs.v1")]=new Map([[key,Promise.resolve({rows:[{text:"Check",id:"0000000000"}]})]])
 return {${extra}relativePath:"system/agreements.md",description:"",body:"stale rule"}
 }
 }}))
 }})
 const {GitMemoryRepo}=await import("./packages/memory-core/src/git")
 const {MemoryBlockCache}=await import("./packages/memory-core/src/compile/cache")
 const repo=new GitMemoryRepo({dir:process.argv[1],agentId:"fixture"})
 const cache=new MemoryBlockCache({store:()=>import("./packages/memory-core/src/compile/block-persist")})
 const compiled=await cache.compileWithExpiries(repo,"test",{agentId:"fixture"})
 await cache.settled()
 const {readLedger}=await import("./packages/memory-core/src/agreements/ledger")
 console.log(JSON.stringify({...compiled,count:(await readLedger(repo)).rows.length}))
 `,
        repo.dir,
      ],
      { cwd: join(import.meta.dir, "../../../.."), stdout: "pipe", stderr: "pipe" },
    )
    // when
    const result = await new Response(child.stdout).text()
    // then
    expect(await child.exited, await new Response(child.stderr).text()).toBe(0)
    const { block, degraded, count } = JSON.parse(result)
    expect(block).toContain("Fixture persona")
    expect(block).not.toContain("stale rule")
    expect(degraded).toHaveLength(1)
    const cache = new MemoryBlockCache({ store: () => import("./block-persist") })
    const current = await cache.compile(repo, "test", { agentId: "fixture" })
    await cache.settled()
    expect(compiledAgreementItems(current)).toHaveLength(3)
    expect(count).toBe(3)
  },
)

it("invisible characters in targets and exceptions remain distinct in the compiled rows", async () => {
  // given
  const texts = ["AB", "A\u200bB"].map((value) => `Review [about "${value}"] [except "${value}"]`)
  const repo = await repoWith({
    "agreements.ops":
      texts
        .flatMap((text) => decideCommand([], { op: "add", text, scope: "global" }, 1).ops)
        .map(line)
        .join("\n") + "\n",
  })
  // when
  const block = await new MemoryBlockCache().compile(repo, "test", { agentId: "fixture" })
  // then
  expect(block).toContain('Review [about "AB"] [except "AB"]')
  expect(block).toContain('Review [about "A\\u200bB"] [except "A\\u200bB"]')
})

it("only the logged rule expires when a released literal has identical wording", async () => {
  // given
  const text = 'Review [about "docs"] [until 2028-02-29]'
  const end = Date.parse("2028-03-01T00:00Z")
  const repo = await repoWith({
    [AGREEMENTS_PATH]: `---\ndescription: Rules\n---\n- [global] ${text} <!-- id: 1234567890; n: 3 -->\n`,
    "agreements.ops": line({ op: "add", t: 0, id: "1111111111", text, scope: "global" }) + "\n",
  })
  const cache = new MemoryBlockCache()
  const counts = async (now: number) =>
    compiledAgreementItems(await cache.compile(repo, "template", { agentId: "fixture" }, undefined, now)).map(
      (item) => item.n,
    )
  // when / then
  expect(await counts(end - 1)).toEqual([0, 3])
  expect(await counts(end)).toEqual([3])
})
