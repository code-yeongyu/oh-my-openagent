import { afterEach, beforeAll, expect, test } from "vitest"

import { createComputerTools } from "../../omo-computer-tool/src/index.ts"
import { type CellName, kernels } from "./cells.ts"
import { buildEngine, realEngine } from "./real-engine.ts"

let binary = ""
beforeAll(() => {
  binary = buildEngine()
}, 600_000)

type Subject = Awaited<ReturnType<typeof realEngine>>
const open: Subject[] = []
afterEach(async () => {
  for (const subject of open.splice(0)) await subject.dispose()
})

/** Runs `cell` and answers its outcome with every image it put in front of the model. */
async function show(
  run: (typeof kernels)[number][1],
  cell: CellName,
  options: Parameters<typeof realEngine>[1] = {},
  withoutPictures = false,
) {
  const subject = await realEngine(binary, options)
  open.push(subject)
  const captureCaps = () => ({ maxWidth: 400, maxHeight: 896 })
  const { dispatch, dropApps } = createComputerTools(subject.engine, cell === "secondDisplay" ? {} : { captureCaps })
  const shown: { type: string; data: string; mimeType: string }[] = []
  const answers: unknown[] = []
  const outcome = await run(
    cell,
    async (input) => {
      if (withoutPictures && Object(input).action === "picture") dropApps()
      const answer = await dispatch("cell", input)
      if (Object(input).action !== "picture") answers.push(answer)
      return answer
    },
    "",
    (image) => shown.push(Object(image)),
  )
  return { subject, outcome, shown, answers: JSON.stringify(answers) }
}

/** Width and height as a PNG states them. */
function pngSize(data: string) {
  const header = Buffer.from(data, "base64")
  return [header.readUInt32BE(16), header.readUInt32BE(20)]
}

test.each(kernels)("%s: a screenshot shows the frame whose pixels a click takes", async (_language, run) => {
  const { subject, outcome, shown, answers } = await show(run, "pictured")
  expect(outcome).toMatchObject([
    { value: { width: 400, height: 300, scale: 0.5, frameId: expect.any(String) } },
    { value: [{ width: 400 }, {}, { width: 400 }], reports: [{}] },
  ])
  const [shot, batch] = JSON.parse(JSON.stringify(outcome))
  expect(shot.picture).toEqual({ frameId: shot.value.frameId })
  // One image a call: a batch shows its last frame.
  expect(batch.picture).toEqual({ frameId: batch.value[2].frameId })
  expect(shown.map(({ type, mimeType, data }) => [type, mimeType, pngSize(data)])).toEqual([
    ["image", "image/png", [400, 300]],
    ["image", "image/png", [400, 300]],
  ])
  for (const { data } of shown) expect(answers).not.toContain(data.slice(0, 200))
  expect(await subject.pointed()).toContain("pointer_move x=500 y=420")
})

test.each(kernels)("%s: a frame too large for a PNG is shown as a JPEG", async (_language, run) => {
  const { outcome, shown } = await show(run, "secondDisplay")
  expect(outcome).toMatchObject({ width: 2880, height: 1800 })
  expect(shown).toMatchObject([{ type: "image", mimeType: "image/jpeg" }])
  // Senpi refuses a longer image.
  expect(shown[0]?.data.length).toBeLessThanOrEqual(4 * 1024 * 1024)
})

test.each(kernels)("%s: secret input keeps the picture back and leaves the frame", async (_language, run) => {
  const extra = { session_timeline: [{ t_ms: 0, secure_input_active: true }] }
  const { subject, outcome, shown } = await show(run, "pictured", { extra })
  expect(outcome).toMatchObject([{ value: { width: 400, imageWithheld: "secure_input" } }, {}])
  expect(JSON.stringify(outcome)).not.toContain('"picture"')
  expect(shown).toEqual([])
  expect(await subject.pointed()).toContain("pointer_move x=500 y=420")
})

test.each(kernels)("%s: a picture that is gone costs a batch no receipt", async (_language, run) => {
  const { subject, outcome, shown } = await show(run, "unshown", {}, true)
  expect(outcome).toEqual(["COMPUTER_PICTURE_GONE", 1, "COMPUTER_PICTURE_GONE"])
  expect(shown).toEqual([])
  expect(await subject.delivered()).toEqual(["text typed"])
})
