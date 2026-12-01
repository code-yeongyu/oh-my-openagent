import { describe, expect, test } from "bun:test"

import { renderForDisk, renderItem, splitItem } from "./index"
import { headerOf, styleOf, syncedEdit } from "./render-for-disk.test-support"
import { captureCurrent } from "./test-support"

// Lead decision r6 and the t05 r7 probe: a BOM file written by the other device keeps exactly one
// leading BOM, its line endings, and stays byte-stable when written again.

describe("renderForDisk keeps a leading UTF-8 BOM (t05 r7 probe, lead)", () => {
  const BASE = "---\nn: 2\nk: x\nz: 1\n---\nbody line\nsecond\n"
  const EDITS: Record<string, (rendered: string) => string> = {
    "change a key": (r) => r.replace("n: 2", "n: 3"),
    "add a key": (r) => r.replace("z: 1", "z: 1\nadded: new"),
    "delete a key": (r) => r.replace("k: x\n", ""),
  }

  test("capturing a BOM file types its frontmatter", () => {
    expect(splitItem("\ufeff---\nn: 2\n---\nbody\n").fm).not.toBeNull()
  })

  for (const [style, eol] of [
    ["lf", "\n"],
    ["crlf", "\r\n"],
  ] as const) {
    const disk = `\ufeff${BASE.replaceAll("\n", eol)}`
    for (const [name, edit] of Object.entries(EDITS)) {
      test(`bom + ${style} file, ${name}: the BOM and the file's line endings are kept, re-capture is a no-op`, async () => {
        const a = await syncedEdit(disk, edit)
        const written = renderForDisk(a, disk) ?? ""
        expect(written.startsWith(`\ufeff---${eol}`), JSON.stringify(written)).toBe(true)
        expect(written.slice(1).startsWith("\ufeff")).toBe(false)
        expect(styleOf(written), JSON.stringify(written)).toBe(style)
        expect(splitItem(written).fm, JSON.stringify(written)).not.toBeNull()
        expect(headerOf(written.slice(1).replaceAll("\r\n", "\n"))).toEqual(headerOf(renderItem(a) ?? ""))
        expect(captureCurrent(a, written), JSON.stringify(written)).toBeNull()
        a.free()
      })
    }
  }
})

describe("renderForDisk writes exactly one BOM for files without valid frontmatter (review d58391c9b3 HIGH 1)", () => {
  function oneLeadingBom(text: string): boolean {
    return text.startsWith("\ufeff") && text.split("\ufeff").length === 2
  }

  const CASES: [string, string, (rendered: string) => string][] = [
    ["a BOM file with no frontmatter", "\ufeffbody\r\n", (r) => `${r}x\r\n`],
    [
      "a BOM file with unparseable frontmatter",
      "\ufeff---\r\nn: [\r\n---\r\nbody\r\n",
      (r) => r.replace("body", "body2"),
    ],
    [
      "a key added to a BOM file with no frontmatter",
      "\ufeffbody\r\n",
      (r) => `---\r\nadded: y\r\n---\r\n${r.replace(/^\ufeff/, "")}`,
    ],
  ]

  for (const [name, disk, edit] of CASES) {
    test(`${name}, edited on one device and written by the other: one BOM, a second write and a recapture are no-ops`, async () => {
      const a = await syncedEdit(disk, edit)
      const written = renderForDisk(a, disk) ?? ""
      expect(oneLeadingBom(written), JSON.stringify(written)).toBe(true)
      expect(renderForDisk(a, written), JSON.stringify(written)).toBe(written)
      expect(captureCurrent(a, written), JSON.stringify(written)).toBeNull()
      a.free()
    })
  }
})

describe("renderForDisk written twice stays byte-stable (review d58391c9b3 MEDIUM 4)", () => {
  const BASE = "---\nn: 2\nk: x\nz: 1\n---\nbody line\nsecond\n"
  const EDITS: Record<string, (rendered: string) => string> = {
    "change a key": (r) => r.replace("n: 2", "n: 3"),
    "add a key": (r) => r.replace("z: 1", "z: 1\nadded: new"),
    "delete a key": (r) => r.replace("k: x\n", ""),
  }
  const STYLES: [string, string][] = [
    ["lf", BASE],
    ["crlf", BASE.replaceAll("\n", "\r\n")],
    ["bom + lf", `\ufeff${BASE}`],
    ["bom + crlf", `\ufeff${BASE.replaceAll("\n", "\r\n")}`],
  ]

  for (const [style, disk] of STYLES) {
    for (const [name, edit] of Object.entries(EDITS)) {
      test(`${style} file, ${name}: renderForDisk(renderForDisk(x)) equals renderForDisk(x)`, async () => {
        const a = await syncedEdit(disk, edit)
        const once = renderForDisk(a, disk) ?? ""
        expect(renderForDisk(a, once), JSON.stringify(once)).toBe(once)
        a.free()
      })
    }
  }
})
