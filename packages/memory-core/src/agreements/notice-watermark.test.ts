import { expect, onTestFinished, test } from "bun:test"
import { calculate } from "./images"
import { episodes } from "./episodes"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { observeWatermarkPublication } from "../concurrency/watermark-publication.test-support"
import { mkdtemp, readdir, readFile, rm, writeFile } from "../fs/resilient"
import { EPISODES_FILENAME, publishEpisodes, readEpisodes } from "./notice-watermark"

async function fixture() {
  const noticesDir = await mkdtemp(join(tmpdir(), "agreement-episodes-"))
  onTestFinished(() => rm(noticesDir, { recursive: true, force: true }))
  return { noticesDir, target: join(noticesDir, EPISODES_FILENAME) }
}

test("3.12 each publication shows the complete previous or next set, including released flags", async () => {
  // given
  const options = await fixture()
  const legacy = join(options.noticesDir, "agreements-flagged.json")
  await writeFile(legacy, JSON.stringify({ version: 1, announced: ["3f9a1c0b2e", "3f9a1c0b2e"] }))
  const { sent } = await readEpisodes(options)
  expect([...sent]).toEqual([JSON.stringify(["3f9a1c0b2e", []])])
  await publishEpisodes(options, sent)
  await rm(legacy)
  // when
  const temporaries = []
  for (const key of ["one", "two"]) {
    sent.add(key)
    temporaries.push(await observeWatermarkPublication(options.target, () => publishEpisodes(options, sent)))
    // then
    expect(JSON.parse(await readFile(options.target, "utf8"))).toEqual([...sent])
    expect(await readEpisodes(options)).toEqual({ sent, changed: false })
  }
  expect(new Set(temporaries).size).toBe(2)
})

test.each(["{", '{"version":2}', "[false]"])(
  "3.12 a damaged episode record %s is preserved and delivery resumes",
  async (bad) => {
    // given
    const options = await fixture()
    await writeFile(options.target, bad)
    // when
    const { sent } = await readEpisodes(options)
    sent.add("proposal")
    await publishEpisodes(options, sent)
    // then
    const saved = (await readdir(options.noticesDir)).find((name) => name.startsWith(EPISODES_FILENAME + ".damaged-"))
    if (!saved) throw Error("missing damaged file")
    expect(await readFile(join(options.noticesDir, saved), "utf8")).toBe(bad)
    expect([...(await readEpisodes(options)).sent]).toEqual(["proposal"])
  },
)

test("a released announcement covers the literal id and leaves a current flag pending", async () => {
  // given
  const options = await fixture()
  const id = "1c520b6155"
  await writeFile(join(options.noticesDir, "agreements-flagged.json"), JSON.stringify({ version: 1, announced: [id] }))
  const text = 'Stop [about "docs"]'
  const picture = `---\ndescription: Rules\n---\n- [global] ${text} <!-- id: ${id}; n: 1 -->\n`
  const current = "1234567890"
  const log =
    [
      { op: "add", t: 1, id: current, text, scope: "global" },
      { op: "breach", t: 2, key: "m", id: current, base: 0 },
    ]
      .map((o) => JSON.stringify(o))
      .join("\n") + "\n"
  // when
  const view = calculate({ picture, log }, 1)
  const { sent } = await readEpisodes(options)
  // then
  expect(episodes(view)).toHaveLength(2)
  expect(
    episodes(view)
      .filter((e) => !sent.has(e.key))
      .map((e) => e.rule.id),
  ).toEqual([current])
})
