import { expect, test } from "bun:test"
import { chmodSync, chownSync, linkSync, renameSync, rmSync, symlinkSync } from "node:fs"
import { connectorFixture } from "./connector-grant.test-support"
import { readConnectorRegistration } from "./connector-registration"

const posix = test.if(process.platform !== "win32")

test("#given a registration for an opaque binding #when read #then policy is local and keys stay private", async () => {
  const f = connectorFixture()
  const registration = await readConnectorRegistration(f.store, f.binding)
  if (process.platform === "win32") return expect(registration).toBeUndefined()
  expect(registration).toMatchObject({ binding: f.binding, max_children: 2, preset_ceiling: "workspace" })
  expect(JSON.stringify(registration).includes(f.document.keys[0].public_key)).toBe(false)
  expect(await readConnectorRegistration({ ...f.store, realmId: "elsewhere" }, f.binding)).toBeUndefined()
  rmSync(f.file)
  expect(await readConnectorRegistration(f.store, f.binding)).toBeUndefined()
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
    const registration = await readConnectorRegistration(f.store, f.binding)
    expect(registration?.harnesses).toEqual(["omo"])
    expect(registration?.cli).toBeUndefined()
    f.write({ ...native, home: f.store.agentDir })
    expect(await readConnectorRegistration(f.store, f.binding)).toBeUndefined()
  },
)

posix("#given insecure registration paths #when read #then neither links nor incorrect modes are trusted", async () => {
  const f = connectorFixture()
  const read = () => readConnectorRegistration(f.store, f.binding)
  chmodSync(f.directory, 0o750)
  expect(await read()).toBeUndefined()
  chmodSync(f.directory, 0o700)
  chmodSync(f.file, 0o640)
  expect(await read()).toBeUndefined()
  chmodSync(f.file, 0o600)
  linkSync(f.file, `${f.file}.link`)
  expect(await read()).toBeUndefined()
  rmSync(`${f.file}.link`)
  renameSync(f.file, `${f.file}.real`)
  symlinkSync(`${f.file}.real`, f.file)
  expect(await read()).toBeUndefined()
  rmSync(f.file)
  renameSync(`${f.file}.real`, f.file)
  renameSync(f.directory, `${f.directory}.real`)
  symlinkSync(`${f.directory}.real`, f.directory)
  expect(await read()).toBeUndefined()
})

test.if(process.geteuid?.() === 0)(
  "#given another uid owns the directory or file #when read #then refuse",
  async () => {
    const f = connectorFixture()
    chownSync(f.file, 1, 1)
    expect(await readConnectorRegistration(f.store, f.binding)).toBeUndefined()
    chownSync(f.file, 0, 0)
    chownSync(f.directory, 1, 1)
    expect(await readConnectorRegistration(f.store, f.binding)).toBeUndefined()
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
    expect(await readConnectorRegistration(f.store, f.binding)).toBeUndefined()
  }
  for (const text of [
    JSON.stringify(f.document).replace('"max_children":2', '"max_children":1,"max_children":2'),
    " ".repeat(65_536) + JSON.stringify(f.document),
  ]) {
    f.write(text)
    expect(await readConnectorRegistration(f.store, f.binding)).toBeUndefined()
  }
})
