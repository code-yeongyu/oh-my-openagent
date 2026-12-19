import { expect, test } from "bun:test"
import { join } from "node:path"
import { unlinkSync, writeFileSync } from "node:fs"

test("Bun flags relative location writes, not external links or shadowed objects", () => {
  const path = join(import.meta.dir, `navigation-${process.pid}.ts`)
  try {
    writeFileSync(
      path,
      `const route = '/docs'; window.location.assign(route); globalThis['location'].href = '/help'; location.assign('https://example.org'); function follow(location: Location) { location.assign('/docs') }; follow(document.location)`,
    )
    const result = Bun.spawnSync(
      [process.execPath, "lint", "--no-script", "--max-warnings=0", "-f", "json", path],
      { cwd: join(import.meta.dir, "..") },
    )
    const { diagnostics }: { diagnostics: { code: string }[] } = JSON.parse(
      result.stdout.toString(),
    )
    expect(diagnostics.map(({ code }) => code)).toEqual([
      "web(no-location-assign-relative-destination)",
      "web(no-location-assign-relative-destination)",
    ])
    expect(result.exitCode).toBe(1)
  } finally {
    unlinkSync(path)
  }
})
