import { expect, test } from "bun:test"

// Isolate the OS command mock from the other desktop scenarios.
const driver = `
  import { execFile } from "node:child_process"
  import { promisify } from "node:util"
  import { runInNewContext } from "node:vm"
  const held = { readable: true, onConsole: true, loginDone: true, screenLocked: false }
  const posts = []
  let facts
  async function command(file, args) {
    if (file === "typist" && args[0] === "--console") {
      return { stdout: JSON.stringify({ ctl: "console", console: facts }) }
    }
    if (file !== "/usr/bin/osascript") throw new Error("unexpected command: " + file)
    const post = (key) => posts.push(key)
    const Application = () => ({ keystroke: post, keyCode: post })
    return { stdout: runInNewContext(args.at(-1), { Application }) }
  }
  Object.defineProperty(execFile, promisify.custom, { value: command })
  if (promisify(execFile) !== command) throw new Error("could not isolate OS commands")
  const { postKeystroke } = await import("./observer.ts")
  const errors = []
  for (const state of [held, { ...held, onConsole: false }, { ...held, screenLocked: true }, {}]) {
    facts = state
    try {
      await postKeystroke(String(100 + errors.length), "typist")
      errors.push(null)
    } catch (error) {
      errors.push(error.message)
    }
  }
  console.log(JSON.stringify({ posts, errors }))
`

test("the desktop observer refuses System Events typing after the login session loses the console", () => {
  // given a session that holds the console only for the first post
  const result = Bun.spawnSync([process.execPath, "-e", driver], { cwd: import.meta.dir })
  // when each attempt asks to type a different token
  expect(result.stderr.toString()).toBe("")
  expect(result.exitCode).toBe(0)
  const { posts, errors } = JSON.parse(result.stdout.toString())
  // then only the first token reached System Events
  expect(posts).toEqual(["100", 36])
  expect(errors[0]).toBeNull()
  expect(errors[1]).toContain("does not hold the console")
  expect(errors[2]).toContain("screen is locked")
  expect(errors[3]).toContain("unreadable")
})
