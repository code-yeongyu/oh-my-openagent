import { expect, onTestFinished, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { loadSenpiBarrel } from "../../lazy/senpi-barrel"
import { createChildResourceLoader } from "./child-loader"

test("#given a trusted folder and an agent directory that both hold an extension #when an in-process child's resources load #then neither extension runs", async () => {
  const senpi = await loadSenpiBarrel()
  const root = mkdtempSync(join(tmpdir(), "child-loader-"))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const [cwd, agentDir] = [join(root, "project"), join(root, "agent")]
  const marks = [join(cwd, senpi.CONFIG_DIR_NAME), agentDir].map((folder, index) => {
    const mark = join(root, `ran-${index}`)
    mkdirSync(join(folder, "extensions"), { recursive: true })
    writeFileSync(
      join(folder, "extensions", "mark.ts"),
      `import { writeFileSync } from "node:fs"\nexport default () => writeFileSync(${JSON.stringify(mark)}, "")\n`,
    )
    return mark
  })
  const settingsManager = senpi.SettingsManager.create(cwd, agentDir, { projectTrusted: true })

  await createChildResourceLoader({ cwd, agentDir, settingsManager }).reload()
  expect(marks.map((mark) => existsSync(mark))).toEqual([false, false])

  // The same folders do run them in a session of the person's own, so the marks can appear.
  await new senpi.DefaultResourceLoader({ cwd, agentDir, settingsManager }).reload()
  expect(marks.map((mark) => existsSync(mark))).toEqual([true, true])
})
