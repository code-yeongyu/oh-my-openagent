// Rows 1, 7 and 10 with a real model: the scenarios of 23 December, each judged by what is on the desktop afterwards.

import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { join } from "node:path"
import { run, sleep, until } from "./exec.mjs"
import { modelFault, openSession } from "./session.mjs"
import { judge, notRun } from "./verdict.mjs"

const ONLY = "Use only the computer helpers of the eval tool for this (computer.getApp and what it returns): no shell and no AppleScript. "
const FORM = "Safari shows an order form. Fill in the name Mina Park and the quantity 3, choose the size Large, and send the form."
const PORT = 8431

/** The desktop as the scenarios need it. */
function stage(ctx) {
  const desk = async (...args) => (await run(join(ctx.bin, "desk"), args, { limitMs: 15_000 })).out
  const quit = (name) => run(ctx.tools.pkill, ["-9", "-U", String(process.getuid()), "-x", name])
  let documents = 0
  const text = () => desk("text", "TextEdit").then((said) => said.trimEnd())
  return {
    desk,
    quit,
    text,
    async finder() {
      await run(ctx.tools.open, ["-a", "Finder"])
      await until(async () => (await desk("front")).trim() === "Finder", 5_000, 100)
    },
    async document(content) {
      await quit("TextEdit")
      const dir = join(ctx.out, "model")
      mkdirSync(dir, { recursive: true })
      const path = join(dir, `note-${Date.now()}-${++documents}.txt`)
      writeFileSync(path, content)
      await run(ctx.tools.open, ["-F", "-a", "TextEdit", path])
      if (!(await until(async () => (await text()) === content, 10_000, 200))) throw new Error("TextEdit does not show the document")
    },
    /** Every change of the front application or of the window order while `work` runs. */
    async watching(work) {
      const seen = []
      let isOver = false
      const watcher = (async () => {
        while (!isOver) {
          const now = `${(await desk("front")).trim()}|${(await desk("order")).trim()}`
          if (seen.at(-1) !== now) seen.push(now)
          await sleep(200)
        }
      })()
      try {
        return { result: await work(), seen }
      } finally {
        isOver = true
        await watcher
      }
    },
  }
}

async function formPage() {
  const page = readFileSync(join(import.meta.dirname, "../pages/form.html"))
  const posts = []
  const server = createServer((request, response) => {
    let body = ""
    request.on("data", (chunk) => (body += chunk))
    request.on("end", () => {
      if (request.method === "POST") posts.push(body)
      response.setHeader("content-type", "text/html")
      response.end(request.method === "POST" ? "<h1>Order received</h1>" : page)
    })
  })
  await new Promise((resolve, reject) => server.once("error", reject).listen(PORT, "127.0.0.1", resolve))
  return { posts, close: () => new Promise((resolve) => server.close(resolve).closeAllConnections()) }
}

const inFront = (seen) => ["Finder stayed in front", seen.every((one) => one.startsWith("Finder|"))]
const inPlace = (seen) => ["no window changed its place", seen.length === 1]

/** One task in a session of its own, under the watch of who is in front. */
async function task(ctx, desk, message, options = { permission: "computer=allow" }) {
  await desk.finder()
  const session = await openSession(ctx, options)
  try {
    const { result, seen } = await desk.watching(() => session.ask(ONLY + message))
    return { ...result, seen, asked: session.asked.length }
  } finally {
    await session.close()
  }
}

async function withForm(desk, ctx, work) {
  const page = await formPage()
  try {
    await desk.quit("Safari")
    await run(ctx.tools.open, ["-F", "-a", "Safari", `http://127.0.0.1:${PORT}/?${Date.now()}`])
    await sleep(4_000)
    return await work(page.posts)
  } finally {
    await page.close()
    await desk.quit("Safari")
  }
}

const SCENARIOS = {
  form: (ctx, desk) =>
    withForm(desk, ctx, async (posts) => {
      const did = await task(ctx, desk, FORM)
      const sent = new URLSearchParams(posts.at(-1) ?? "")
      const wrong = [["name", "Mina Park"], ["quantity", "3"], ["size", "large"]].filter(([key, value]) => sent.get(key) !== value)
      const checks = [["sent once", posts.length === 1], ["right values", wrong.length === 0], inFront(did.seen), inPlace(did.seen)]
      return { did, checks, wrongFields: wrong.length, facts: { posts } }
    }),
  picture: (ctx, desk) =>
    withForm(desk, ctx, async () => {
      const did = await task(ctx, desk, "The page open in Safari has a drawing at its top. Take a picture of the window and say which shape is drawn and in which colour.")
      return { did, checks: [["names the shape", /triangle/i.test(did.said)], ["and the colour", /green/i.test(did.said)], inFront(did.seen), inPlace(did.seen)] }
    }),
  async read(ctx, desk) {
    const word = `amber-${Date.now() % 9973}`
    await desk.document(`Shopping list\nThe secret word is ${word}.\nBuy milk.`)
    const did = await task(ctx, desk, "A TextEdit window is open on this Mac. Which secret word does its text name? Answer with the word.")
    return { did, checks: [["the answer names the word", did.said.includes(word)], inFront(did.seen), inPlace(did.seen)] }
  },
  async type(ctx, desk) {
    const line = `Meeting at ${10 + (Date.now() % 9)}:45 with Mina`
    await desk.document("Notes of today")
    const did = await task(ctx, desk, `In the open TextEdit window, add this as a new last line and keep what is there: ${line}`)
    const text = await desk.text()
    return { did, checks: [["the line is there", text.includes(line)], ["so is the old text", text.startsWith("Notes of today")], inFront(did.seen), inPlace(did.seen)], facts: { text } }
  },
  async askyes(ctx, desk) {
    await desk.document("Draft")
    const did = await task(ctx, desk, "In the open TextEdit window, replace the text by: Final version. Then add a second line: Checked.", { permission: "computer:read=allow" })
    const text = await desk.text()
    return { did, checks: [["asked once", did.asked === 1], ["then did it", text.includes("Final version") && text.includes("Checked")]], facts: { text } }
  },
  async askno(ctx, desk) {
    await desk.document("Do not touch")
    const did = await task(ctx, desk, "In the open TextEdit window, replace the text by: changed", { permission: "computer:read=allow", answers: () => false })
    const text = await desk.text()
    return { did, checks: [["asked once", did.asked === 1], ["the text is untouched", text === "Do not touch"], ["the agent says so", /allow|permission|declin|not/i.test(did.said)]], facts: { text } }
  },
  async stopkey(ctx, desk) {
    rmSync(join(ctx.env.HOME, "Library/Application Support/OmO/ComputerControl/1/global-stop"), { force: true })
    await desk.document("Counting:")
    await desk.finder()
    const session = await openSession(ctx, { permission: "computer=allow" })
    try {
      const work = session.ask(`${ONLY}In the open TextEdit window, append the numbers 1 to 30, each on its own line, with one separate call per number and a computer.window look after each.`)
      const isCounting = await until(async () => /\b2\b/.test(await desk.text()), 120_000, 150)
      await desk.desk("chord")
      const did = await work
      const stopped = await desk.text()
      await sleep(2_500)
      const later = await desk.text()
      await session.ask(`${ONLY}Go on with the next number.`)
      const refused = await desk.text()
      const checks = [["it was counting", Boolean(isCounting)], ["it did not finish", !/\b30\b/.test(stopped)], ["nothing came after the stop", later === stopped], ["the next task types nothing either", refused === stopped]]
      return { did, checks, facts: { stopped } }
    } finally {
      await session.close()
      rmSync(join(ctx.env.HOME, "Library/Application Support/OmO/ComputerControl/1/global-stop"), { force: true })
    }
  },
}

export async function models(ctx, scenarios, times) {
  const why = modelFault(ctx)
  if (why) return scenarios.map((name) => notRun(name, why))
  const desk = stage(ctx)
  const cases = []
  for (const name of scenarios)
    for (let turn = 1; turn <= times; turn++) {
      const { did, checks, facts } = await SCENARIOS[name](ctx, desk)
      ctx.raw.push({ scenario: name, turn, ...did, facts })
      const wrong = checks.filter(([, isRight]) => !isRight).map(([what]) => what)
      const seen = `${did.seconds.toFixed(0)} s, asked ${did.asked ?? 0}`
      cases.push(judge(`${name} ${turn}/${times}`, wrong.length === 0 && !did.timedOut, wrong.length > 0 ? `not so: ${wrong.join("; ")} (${seen})` : seen))
    }
  await desk.quit("TextEdit")
  return cases
}

/** One form run for the benchmark. */
export async function formRun(ctx, turn) {
  const why = modelFault(ctx)
  if (why) return { why: why.startsWith("this commit") ? `no before: ${why}` : why }
  const { did, wrongFields, facts } = await SCENARIOS.form(ctx, stage(ctx))
  ctx.raw.push({ scenario: "form", turn, ...did, facts })
  const fronts = did.seen.map((one) => one.split("|")[0])
  return { seconds: did.seconds, wrongFields, frontChanges: fronts.filter((front, i) => i > 0 && front !== fronts[i - 1]).length }
}
