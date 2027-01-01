import { afterEach, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const installer = join(import.meta.dir, "..", "scripts", "install.sh")
const bash = ["/bin/bash", "/usr/bin/bash"].find(existsSync) ?? "/bin/bash"
const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/** Resolves a channel with `fetch` replaced: it records each address and answers `answer`, or fails without one. */
function resolve(want: string, answer?: string) {
  const root = mkdtempSync(join(tmpdir(), "omo-installer-channel-"))
  roots.push(root)
  const log = join(root, "asked")
  const body =
    'fetch() { printf "%s\\n" "$1" >> "$ASKED"; [ -n "$ANSWER" ] && printf "%s\\n" "$ANSWER"; }\nresolve_version "$1" https://mirror.test'
  const result = spawnSync(bash, ["-c", `source ${JSON.stringify(installer)}\n${body}`, "installer-test", want], {
    encoding: "utf8",
    env: { PATH: "/usr/bin:/bin", HOME: root, ASKED: log, ANSWER: answer ?? "" },
  })
  return { result, asked: existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [] }
}

describe.skipIf(process.platform === "win32")("install.sh channel lookup", () => {
  test("the mirror's answer is the version", () => {
    const { result, asked } = resolve("latest", "5.1.201")
    expect(result.stdout.trim()).toBe("5.1.201")
    expect(asked).toEqual(["https://mirror.test/channels/latest"])
  })

  test("without a usable answer it stops and asks no other source, which could name an older release", () => {
    for (const answer of [undefined, "<html>"]) {
      const { result, asked } = resolve("latest", answer)
      expect(result.status).toBe(1)
      expect(result.stdout).toBe("")
      expect(result.stderr).toContain("Nothing was installed. Try again later")
      expect(asked).toEqual(["https://mirror.test/channels/latest"])
    }
  })

  test("an exact version needs no lookup", () => {
    const { result, asked } = resolve("5.1.200")
    expect(result.stdout.trim()).toBe("5.1.200")
    expect(asked).toEqual([])
  })
})
