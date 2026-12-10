import { describe, expect, test } from "bun:test"

import type { LoroDoc } from "../../crdt/loro-runtime"
import type { ItemDevice } from "./device"
import {
  captureOnDevice,
  createDeviceItemDoc,
  itemFrontier,
  recordMaterialized,
  renderDocContent,
  renderForDisk,
} from "./index"
import { legacyCapture, legacyWrite } from "./legacy-engine.test-support"
import { canonicalText } from "./style"
import { newDoc, withDevices } from "./test-support"

// #15913 upgrade and mixed-version rows: an item written by an older engine stores its body with the
// file's CRLF endings and has no style record. Upgrading must not turn an unchanged file into a new
// version, a real edit must touch only the lines it changed (two concurrent whole-body rewrites would
// duplicate every line under the line merge of #12279), and a device still on the older build
// (legacy-engine.test-support.ts) must keep merging cleanly with an upgraded one.

const KEY = "note.md"
const LINES = Array.from({ length: 20 }, (_, i) => `line ${String(i).padStart(2, "0")} of the note`)
const FILE = `---\r\ndescription: probe\r\n---\r\n${LINES.map((line) => `${line}\r\n`).join("")}`

// Ops an update adds: a whole-body rewrite of FILE is well over 400; a one-line edit is a few dozen.
function opsIn(doc: LoroDoc, update: Uint8Array): number {
  const fork = doc.fork()
  try {
    const before = [...fork.oplogVersion().toJSON().values()].reduce((a, b) => a + b, 0)
    fork.import(update)
    return [...fork.oplogVersion().toJSON().values()].reduce((a, b) => a + b, 0) - before
  } finally {
    fork.free()
  }
}

function bodyLines(text: string): string[] {
  return (
    canonicalText(text)
      .split("---\n")[2]
      ?.split("\n")
      .filter((line) => line !== "") ?? []
  )
}

function expectEachLineOnce(text: string): void {
  const lines = bodyLines(text)
  expect(new Set(lines).size, JSON.stringify(text)).toBe(lines.length)
}

/** One upgraded device as its item store drives it: capture against the materialised baseline, then write. */
class Upgraded {
  file: string | null = null
  private base: { text: string; frontier: ReturnType<typeof itemFrontier> } = { text: "", frontier: [] }

  private constructor(
    private readonly device: ItemDevice,
    readonly doc: LoroDoc,
  ) {}

  static async open(device: ItemDevice): Promise<Upgraded> {
    return new Upgraded(device, await createDeviceItemDoc(device))
  }

  async capture(): Promise<Uint8Array | null> {
    if (this.file === null || this.file === this.base.text) return null
    const update = await captureOnDevice(this.device, KEY, this.doc, this.base.text, this.base.frontier, this.file)
    if (update !== null) this.doc.import(update)
    return update
  }

  free(): void {
    this.doc.free()
  }

  async write(text?: string): Promise<void> {
    this.file = text ?? renderForDisk(this.doc, this.file)
    if (this.file === null) return
    await recordMaterialized(this.device, KEY, this.doc, itemFrontier(this.doc), this.file)
    this.base = { text: this.file, frontier: itemFrontier(this.doc) }
  }
}

describe("upgrading devices that hold an item written by an older engine", () => {
  test("an unchanged CRLF file creates no version, and a real edit lands once, line by line", async () => {
    await withDevices(2, async ([da, db]) => {
      if (da === undefined || db === undefined) throw new Error("no devices")
      const older = await newDoc("9")
      const a = await Upgraded.open(da)
      const b = await Upgraded.open(db)
      try {
        legacyCapture(older, FILE)
        for (const device of [a, b]) device.doc.import(older.export({ mode: "update" }))
        await a.write(FILE)
        await b.write(legacyWrite(b.doc, null))
        const files = [a.file, b.file]

        for (const device of [a, b]) {
          const frontier = itemFrontier(device.doc)
          expect(await device.capture()).toBeNull()
          const forced = await captureOnDevice(
            device === a ? da : db,
            KEY,
            device.doc,
            renderDocContent(device.doc),
            itemFrontier(device.doc),
            device.file ?? "",
          )
          expect(forced).toBeNull()
          expect(itemFrontier(device.doc)).toEqual(frontier)
          expect(renderForDisk(device.doc, device.file)).toBe(device.file)
        }
        expect([a.file, b.file]).toEqual(files)

        a.file = FILE.replace("line 03 of the note", "line 03 edited on a")
        const fromA = await a.capture()
        if (fromA === null) throw new Error("the edit made no update")
        expect(opsIn(b.doc, fromA)).toBeLessThan(80)
        b.doc.import(fromA)
        b.file = `${b.file ?? ""}a line b appended\r\n`
        const fromB = await b.capture()
        if (fromB === null) throw new Error("the append made no update")
        expect(opsIn(a.doc, fromB)).toBeLessThan(80)
        a.doc.import(fromB)
        await a.write()
        await b.write()
        expect(a.file).toBe(b.file)
        expectEachLineOnce(a.file ?? "")
        expect(bodyLines(a.file ?? "")).toContain("line 03 edited on a")
        expect(bodyLines(a.file ?? "")).toContain("a line b appended")
        expect(bodyLines(a.file ?? "")).toHaveLength(LINES.length + 1)
      } finally {
        a.free()
        b.free()
        older.free()
      }
    })
  })
})

describe("one upgraded device and one device on the older build edit the same CRLF file", () => {
  test("no duplicated line, no whole-body version, and every real write merges both ways", async () => {
    await withDevices(1, async ([dn]) => {
      if (dn === undefined) throw new Error("no device")
      const upgraded = await Upgraded.open(dn)
      const older = await newDoc("9")
      try {
        let olderFile = FILE
        const send = (from: LoroDoc, to: LoroDoc) => to.import(from.export({ mode: "update" }))

        const created = legacyCapture(older, olderFile)
        expect(created).not.toBeNull()
        send(older, upgraded.doc)
        await upgraded.write()

        // A cycle with no edit: neither side writes a version.
        expect(await upgraded.capture()).toBeNull()
        expect(legacyCapture(older, olderFile)).toBeNull()

        upgraded.file = `${upgraded.file ?? ""}written on the upgraded device\r\n`
        const fromNew = await upgraded.capture()
        if (fromNew === null) throw new Error("the upgraded edit made no update")
        expect(opsIn(older, fromNew)).toBeLessThan(80)
        send(upgraded.doc, older)
        olderFile = legacyWrite(older, olderFile)
        expectEachLineOnce(olderFile)

        // Concurrent edits: the older device changes line 01, the upgraded one line 15.
        const fromOld = legacyCapture(
          older,
          olderFile.replace("line 01 of the note", "line 01 edited on the older build"),
        )
        upgraded.file = (upgraded.file ?? "").replace("line 15 of the note", "line 15 edited on the upgraded device")
        const concurrent = await upgraded.capture()
        if (fromOld === null || concurrent === null) throw new Error("an edit made no update")
        expect(opsIn(upgraded.doc, fromOld)).toBeLessThan(80)
        expect(opsIn(older, concurrent)).toBeLessThan(80)
        send(older, upgraded.doc)
        send(upgraded.doc, older)
        await upgraded.write()
        olderFile = legacyWrite(older, olderFile.replace("line 01 of the note", "line 01 edited on the older build"))

        for (const text of [upgraded.file ?? "", olderFile]) {
          expectEachLineOnce(text)
          expect(bodyLines(text)).toContain("line 01 edited on the older build")
          expect(bodyLines(text)).toContain("line 15 edited on the upgraded device")
          expect(bodyLines(text)).toHaveLength(LINES.length + 1)
        }
        expect(olderFile).toBe(upgraded.file)

        // A further cycle with no edit: no ping-pong of versions in either direction.
        expect(await upgraded.capture()).toBeNull()
        expect(legacyCapture(older, olderFile)).toBeNull()
      } finally {
        upgraded.free()
        older.free()
      }
    })
  })
})
