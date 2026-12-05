import { expect, onTestFinished, spyOn, test } from "bun:test"
import { chmodSync, linkSync, renameSync, rmSync, symlinkSync } from "node:fs"
import { connectorFixture } from "./connector-grant.test-support"
import { createConnectorRegistrationReader, readConnectorRegistration } from "./connector-registration"

const posix = test.if(process.platform !== "win32")
const invalid = { kind: "refused", reason: "invalid_registration" } as const

test("#given a registration for an opaque binding #when read #then policy is local and keys stay private", async () => {
  const f = connectorFixture()
  const result = await readConnectorRegistration(f.store, f.binding)
  if (process.platform === "win32") return expect(result).toEqual(invalid)
  expect(result).toMatchObject({
    kind: "registered",
    registration: { binding: f.binding, max_children: 2, preset_ceiling: "workspace" },
  })
  expect(JSON.stringify(result).includes(f.document.keys[0].public_key)).toBe(false)
  expect(await readConnectorRegistration({ ...f.store, realmId: "elsewhere" }, f.binding)).toEqual(invalid)
  rmSync(f.file)
  expect(await readConnectorRegistration(f.store, f.binding)).toEqual(invalid)
})

posix(
  "#given no foreign host #when reading a native registration #then no executable or state pins are needed",
  async () => {
    const f = connectorFixture()
    const native = {
      ...f.document,
      harnesses: ["omo"],
      bun: undefined,
      cli: undefined,
      home: undefined,
      state_dir: undefined,
    }
    f.write(native)
    const result = await readConnectorRegistration(f.store, f.binding)
    if (result.kind !== "registered") throw new Error("native registration unavailable")
    expect(result.registration.harnesses).toEqual(["omo"])
    expect(result.registration.cli).toBeUndefined()
    f.write({ ...native, home: f.store.agentDir })
    expect(await readConnectorRegistration(f.store, f.binding)).toEqual(invalid)
  },
)

posix("#given insecure registration paths #when read #then neither links nor incorrect modes are trusted", async () => {
  const f = connectorFixture()
  const read = () => readConnectorRegistration(f.store, f.binding)
  chmodSync(f.directory, 0o750)
  expect(await read()).toEqual(invalid)
  chmodSync(f.directory, 0o700)
  chmodSync(f.file, 0o640)
  expect(await read()).toEqual(invalid)
  chmodSync(f.file, 0o600)
  linkSync(f.file, `${f.file}.link`)
  expect(await read()).toEqual(invalid)
  rmSync(`${f.file}.link`)
  renameSync(f.file, `${f.file}.real`)
  symlinkSync(`${f.file}.real`, f.file)
  expect(await read()).toEqual(invalid)
  rmSync(f.file)
  renameSync(`${f.file}.real`, f.file)
  renameSync(f.directory, `${f.directory}.real`)
  symlinkSync(`${f.directory}.real`, f.directory)
  expect(await read()).toEqual(invalid)
})

posix(
  "#given only the file owner differs #when read #then return a typed refusal before reading any bytes",
  async () => {
    const f = connectorFixture()
    let directories = 0
    const byteReads: Array<() => number> = []
    const read = createConnectorRegistrationReader(async (file) => {
      const info = await file.stat({ bigint: true })
      if (info.isDirectory()) {
        directories++
        return info
      }
      const readBytes = spyOn(file, "read")
      onTestFinished(() => readBytes.mockRestore())
      byteReads.push(() => readBytes.mock.calls.length)
      return Object.assign(info, { uid: info.uid + 1n })
    })
    expect(await read(f.store, f.binding)).toEqual({ kind: "refused", reason: "file_owner_mismatch" })
    expect(directories).toBe(2)
    expect(byteReads.map((count) => count())).toEqual([0])
  },
)

posix(
  "#given another uid owns the registration directory #when read #then refuse before inspecting the file",
  async () => {
    const f = connectorFixture()
    let directories = 0
    let files = 0
    const read = createConnectorRegistrationReader(async (file) => {
      const info = await file.stat({ bigint: true })
      if (!info.isDirectory()) files++
      else if (++directories === 2) return Object.assign(info, { uid: info.uid + 1n })
      return info
    })
    expect(await read(f.store, f.binding)).toEqual({ kind: "refused", reason: "directory_owner_mismatch" })
    expect(files).toBe(0)
  },
)

posix("#given malformed registration data #when read #then exact fields, key and byte bounds apply", async () => {
  const f = connectorFixture()
  const key = f.document.keys[0]
  for (const patch of [
    { binding: "another" },
    { issuer: "" },
    { extra: true },
    { keys: [] },
    { keys: [key, key] },
    { keys: [key, key, key] },
    { keys: [{ ...key, extra: true }] },
    { keys: [{ ...key, public_key: `${key.public_key}=` }] },
    { keys: [{ ...key, public_key: "AA" }] },
    { scopes: ["threads.list"] },
    { scopes: ["threads.read", "threads.read"] },
    { harnesses: "omo" },
    { preset_ceiling: "other" },
    { max_children: 1.5 },
    { cli: undefined },
    { home: "relative" },
  ]) {
    f.write({ ...f.document, ...patch })
    expect(await readConnectorRegistration(f.store, f.binding)).toEqual(invalid)
  }
  for (const text of [
    JSON.stringify(f.document).replace('"max_children":2', '"max_children":1,"max_children":2'),
    " ".repeat(65_536) + JSON.stringify(f.document),
  ]) {
    f.write(text)
    expect(await readConnectorRegistration(f.store, f.binding)).toEqual(invalid)
  }
})
