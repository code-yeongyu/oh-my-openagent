import { describe, expect, test } from "bun:test"

import { loadLoroRuntime, type LoroDoc } from "../../crdt/loro-runtime"
import { analyzeHistory } from "./history"
import {
  captureOnDevice,
  createDeviceItemDoc,
  itemFrontier,
  recordMaterialized,
  renderDocContent,
  renderForDisk,
  renderItem,
} from "./index"
import { writeNatural } from "./key-writers"
import { legacyCapture } from "./legacy-engine.test-support"
import { canonicalText, readStyle, STYLE_NAME } from "./style"
import { captureCurrent, captureInto, newDoc, withDevices } from "./test-support"

// sync-design §2 "Recorded style" (#15913): rule 2 (a style-only capture records nothing) and rule 4
// (an item without a readable record renders exactly as an older engine does, and an older engine
// ignores the record).

const WINDOWS = "\ufeff---\r\ntitle: A\r\n---\r\nbody\r\n"

// An item written by an engine that predates the style record: content only.
async function olderEngineItem(): Promise<LoroDoc> {
  const doc = await newDoc("7")
  writeNatural(doc, "title", { kind: "reg", value: "A" })
  doc.getText("body").insert(0, "body\n")
  doc.commit()
  return doc
}

describe("an item without a readable style record (rule 4)", () => {
  test("a new file is canonical LF without a BOM, and an existing file keeps its own style", async () => {
    const doc = await olderEngineItem()
    expect(readStyle(doc)).toBeNull()
    expect(renderForDisk(doc, null)).toBe("---\ntitle: A\n---\nbody\n")
    // As before the record existed: the written header lines and the BOM follow the disk file, the body is as stored.
    expect(renderForDisk(doc, "\ufeff---\r\ntitle: B\r\n---\r\nbody\r\n")).toBe(
      "\ufeff---\r\ntitle: A\r\n---\r\nbody\n",
    )
    doc.free()
  })

  test("a style value this device cannot read renders as if there were none", async () => {
    const doc = await olderEngineItem()
    doc.getMap(STYLE_NAME).set("eol", "cr")
    doc.getMap(STYLE_NAME).set("bom", true)
    doc.commit()
    expect(readStyle(doc)).toBeNull()
    expect(renderForDisk(doc, null)).toBe("---\ntitle: A\n---\nbody\n")
    doc.free()
  })

  test("a doc carrying the record loads and renders in the paths an older engine uses", async () => {
    const writer = await newDoc("1")
    captureInto(writer, "", [], WINDOWS)
    const { LoroDoc } = await loadLoroRuntime()
    const reader = new LoroDoc()
    reader.import(writer.export({ mode: "snapshot" }))
    // An older engine renders the typed frontmatter canonically and the body as stored: what it showed before.
    expect(renderItem(reader)).toBe("---\ntitle: A\n---\nbody\r\n")
    expect(renderDocContent(reader)).toBe(renderItem(writer) ?? "")
    expect([...analyzeHistory(reader).keys.keys()]).toEqual(["title"])
    expect(renderForDisk(reader, null)).toBe(WINDOWS)
    writer.free()
    reader.free()
  })
})

describe("the style record follows content versions only (rule 2)", () => {
  test("re-saving the same content in another style writes nothing; a content edit records its writer's style", async () => {
    const doc = await newDoc("1")
    captureInto(doc, "", [], WINDOWS)
    expect(readStyle(doc)).toEqual({ eol: "crlf", bom: true })
    const frontier = itemFrontier(doc)
    expect(captureCurrent(doc, "---\ntitle: A\n---\nbody\n")).toBeNull()
    expect(itemFrontier(doc)).toEqual(frontier)
    expect(readStyle(doc)).toEqual({ eol: "crlf", bom: true })
    expect(captureCurrent(doc, "---\ntitle: A\n---\nbody\nedited on a mac\n")).not.toBeNull()
    expect(readStyle(doc)).toEqual({ eol: "lf", bom: false })
    doc.free()
  })
})

describe("the baseline and the stored body are compared as content (rule 1)", () => {
  test("a capture whose baseline is the file this device wrote in the recorded style edits the item, at the current and at a stale frontier", async () => {
    const doc = await newDoc("1")
    captureInto(doc, "", [], WINDOWS)
    const disk = renderForDisk(doc, null) ?? ""
    expect(disk).toBe(WINDOWS)
    const base = itemFrontier(doc)
    captureInto(doc, disk, base, WINDOWS.replace("body\r\n", "body\r\nfirst edit\r\n"))
    expect(canonicalText(renderItem(doc) ?? "")).toBe("---\ntitle: A\n---\nbody\nfirst edit\n")
    // The device's file is still the one written at `base`: a stale baseline, merged onto the current item.
    captureInto(doc, disk, base, WINDOWS.replace("title: A", "title: B"))
    expect(canonicalText(renderItem(doc) ?? "")).toBe("---\ntitle: B\n---\nbody\nfirst edit\n")
    doc.free()
  })

  test("a drift edit of a minority-ending line in a mixed stored body lands once, in the body's dominant ending", async () => {
    await withDevices(1, async ([device]) => {
      if (device === undefined) throw new Error("no device")
      const mixed = "---\r\ndescription: probe\r\n---\r\none\r\ntwo\nthree\r\nfour\r\n"
      const older = await newDoc("9")
      legacyCapture(older, mixed)
      const doc = await createDeviceItemDoc(device)
      doc.import(older.export({ mode: "update" }))
      older.free()
      try {
        expect(doc.getText("body").toString()).toBe("one\r\ntwo\nthree\r\nfour\r\n")
        const base = itemFrontier(doc)
        await recordMaterialized(device, "note.md", doc, base, mixed)
        // The receipt for `base` has landed, so this capture is a drift (field-delta).
        const update = await captureOnDevice(
          device,
          "note.md",
          doc,
          mixed,
          base,
          mixed.replace("two\n", "two edited\n"),
        )
        if (update === null) throw new Error("the edit made no update")
        doc.import(update)
        expect(doc.getText("body").toString()).toBe("one\r\ntwo edited\r\nthree\r\nfour\r\n")
      } finally {
        doc.free()
      }
    })
  })
})
