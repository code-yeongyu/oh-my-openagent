// Live check of opening an application in the background (crates/omo-computer-backend-macos/src/apps):
//   bun hosted-macos-app-open.ts <open_app example executable>
//
// It runs on a GitHub-hosted macOS runner, or in a disposable QA desktop session that says so with
// OMO_COMPUTER_QA_SESSION=1 and names its Mac in PROBE_IMAGE. The caller needs the Accessibility grant.
//
// Calculator stands for the user's application, TextEdit is opened. The front application is sampled here, from
// outside the engine, through `lsappinfo`: while the call runs, and 12 times after it, 0.5 s apart. The last leg opens
// TextEdit with an activating `open` and passes only when the same samples change.
//
// It exits 1 unless every leg reads PASS.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  type Answer,
  judge,
  type LegName,
  pidIn,
  refusalToRun,
  SAMPLE_EVERY_MS,
  SAMPLES_AFTER,
} from "./hosted-macos-app-open-rule.ts"

const EDITOR = "com.apple.TextEdit"
const CALCULATOR = "com.apple.calculator"
const FRONT_DEADLINE_MS = 15_000
const CALL_TIMEOUT_MS = 60_000

/** An application without a window or a menu bar, which can never be in front. */
const NO_MENU_SWIFT = `import AppKit
NSApplication.shared.setActivationPolicy(.prohibited)
NSApplication.shared.run()
`
const NO_MENU_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>dev.omo.qa.no-menu</string>
<key>CFBundleExecutable</key><string>no-menu</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>LSBackgroundOnly</key><true/>
</dict></plist>
`

async function output(command: readonly string[]): Promise<string> {
  const child = Bun.spawn([...command], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "inherit",
    timeout: CALL_TIMEOUT_MS,
  })
  const [text, code] = await Promise.all([new Response(child.stdout).text(), child.exited])
  if (code !== 0) throw new Error(`${command[0]} ${command.slice(1).join(" ")} exited ${code}`)
  return text.trim()
}

async function frontPid(): Promise<number | null> {
  const front = await output(["/usr/bin/lsappinfo", "front"])
  return front === "" ? null : pidIn(await output(["/usr/bin/lsappinfo", "info", "-only", "pid", front]))
}

class Check {
  readonly #started = new Set<number>()

  constructor(readonly engine: string) {}

  /** Every act on the desktop goes through here: this session must have the console right before it. */
  async act(command: readonly string[]): Promise<string> {
    await output([this.engine, "console"])
    return output(command)
  }

  async ask(...args: readonly string[]): Promise<Answer> {
    const answer: unknown = JSON.parse(await this.act([this.engine, ...args]))
    return Object(answer)
  }

  async #pid(target: string): Promise<number> {
    const { pid } = await this.ask("pid", target)
    // stop() signals these: 0 or a negative number would end a whole process group.
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 1)
      throw new Error(`no process id of ${target}: ${pid}`)
    this.#started.add(pid)
    return pid
  }

  /** Puts the user's application in front and proves it from outside. */
  async #userWorks(): Promise<number> {
    await this.act(["/usr/bin/open", "-b", CALCULATOR])
    const origin = await this.#pid(CALCULATOR)
    const until = Date.now() + FRONT_DEADLINE_MS
    while ((await frontPid()) !== origin) {
      if (Date.now() >= until) throw new Error("the user's application did not come to the front")
      await Bun.sleep(100)
    }
    return origin
  }

  async leg(name: LegName, target: string, call: () => Promise<Answer>): Promise<boolean> {
    const origin = await this.#userWorks()
    const during: (number | null)[] = []
    let isRunning = true
    const sampled = (async () => {
      while (isRunning) {
        during.push(await frontPid())
        await Bun.sleep(SAMPLE_EVERY_MS)
      }
    })()
    let answer: Answer
    try {
      answer = await call()
    } finally {
      isRunning = false
      await sampled
    }
    console.log(`ANSWER ${name} ${JSON.stringify(answer)}`)
    const after: (number | null)[] = []
    while (after.length < SAMPLES_AFTER) {
      after.push(await frontPid())
      await Bun.sleep(SAMPLE_EVERY_MS)
    }
    const targetPid = await this.#pid(target)
    const { verdict, why } = judge(name, { origin, target: targetPid, during, after, answer })
    console.log(
      `LEG ${name} ${verdict} origin=${origin} target=${targetPid} during=${during} after=${after} answer=${JSON.stringify(answer)}${why && ` why=${why}`}`,
    )
    return verdict === "PASS"
  }

  async startNoMenu(app: string): Promise<void> {
    const macos = join(app, "Contents", "MacOS")
    mkdirSync(macos, { recursive: true })
    writeFileSync(join(app, "Contents", "Info.plist"), NO_MENU_PLIST)
    const source = join(app, "..", "no-menu.swift")
    writeFileSync(source, NO_MENU_SWIFT)
    await output(["/usr/bin/xcrun", "swiftc", "-o", join(macos, "no-menu"), source])
    await this.act(["/usr/bin/open", "-g", app])
    await this.#pid(app)
  }

  /** Ends what this check started, and nothing else. */
  stop(): void {
    for (const pid of this.#started) {
      try {
        process.kill(pid)
      } catch (error) {
        console.log(`NOT STOPPED ${pid}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }
}

async function measure(engine: string, scratch: string): Promise<boolean> {
  for (const name of ["TextEdit", "Calculator"]) {
    if (Bun.spawnSync(["/usr/bin/pgrep", "-x", name]).exitCode === 0) {
      throw new Error(`${name} is running already; this check would close its windows`)
    }
  }
  const check = new Check(engine)
  const noMenu = join(scratch, "NoMenu.app")
  const passed: boolean[] = []
  try {
    passed.push(await check.leg("launch-background", EDITOR, () => check.ask("open", EDITOR)))
    await check.ask("close-windows", EDITOR)
    passed.push(await check.leg("reopen-background", EDITOR, () => check.ask("open", EDITOR)))
    await check.startNoMenu(noMenu)
    passed.push(await check.leg("no-menu-path", noMenu, () => check.ask("open", noMenu)))
    await check.ask("close-windows", EDITOR)
    const activate = async (): Promise<Answer> => {
      await check.act(["/usr/bin/open", "-b", EDITOR])
      return { result: "activating open" }
    }
    passed.push(await check.leg("activating-control", EDITOR, activate))
  } finally {
    check.stop()
  }
  return passed.every(Boolean)
}

const [engine] = process.argv.slice(2)
const refusal = refusalToRun({
  platform: process.platform,
  runnerEnvironment: process.env.RUNNER_ENVIRONMENT,
  qaSession: process.env.OMO_COMPUTER_QA_SESSION,
  image: process.env.PROBE_IMAGE,
})
if (refusal !== null || engine === undefined) {
  console.error(`background open check refused: ${refusal ?? "usage: hosted-macos-app-open.ts <open_app executable>"}`)
  process.exitCode = 2
} else {
  const scratch = mkdtempSync(join(tmpdir(), "app-open-"))
  try {
    process.exitCode = (await measure(engine, scratch)) ? 0 : 1
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}
