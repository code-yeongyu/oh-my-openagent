import { expect, onTestFinished, test } from "bun:test"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { observeWatermarkPublication } from "../concurrency/watermark-publication.test-support"
import { mkdtemp, readFile, rm, writeFile } from "../fs/resilient"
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

test.each(["{", '{"version":2}', "[false]"])("3.12 a damaged episode record %s cannot reset delivery", async (bad) => {
  // given
  const options = await fixture()
  await writeFile(options.target, bad)
  // when
  await expect(readEpisodes(options)).rejects.toThrow()
  // then
  expect(await readFile(options.target, "utf8")).toBe(bad)
})
