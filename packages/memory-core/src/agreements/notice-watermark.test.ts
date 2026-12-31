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

test("a released flag on the first of two colliding targets stays announced after migration", async () => {
  // given
  const options = await fixture()
  const id = "1c520b6155"
  await writeFile(join(options.noticesDir, "agreements-flagged.json"), JSON.stringify({ version: 1, announced: [id] }))
  const picture = [
    "---",
    "description: Rules",
    "---",
    ...["docs", "docs!"].map((target) => `- [global] Stop [about "${target}"] <!-- by: human; n: 3 -->`),
    " ",
  ].join("\n")
  // when
  const view = calculate({ picture, log: undefined }, 3)
  const { sent } = await readEpisodes(options, view.ops)
  // then
  expect(view.rows).toHaveLength(2)
  expect(view.rules.get("80c7e09257")?.text).toBe('Stop [about "docs"]')
  expect(
    episodes(view)
      .filter((e) => !sent.has(e.key))
      .map((e) => e.rule.text),
  ).toEqual(['Stop [about "docs!"]'])
  await publishEpisodes(options, sent)
  expect((await readEpisodes(options, [...view.ops].reverse())).sent).toEqual(sent)
})
