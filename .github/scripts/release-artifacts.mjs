import { createHash } from "node:crypto"
import { appendFileSync, copyFileSync, createReadStream, lstatSync, mkdirSync, readdirSync } from "node:fs"
import { basename, join } from "node:path"

const platforms = [
  "linux-x64",
  "linux-x64-baseline",
  "linux-arm64",
  "linux-x64-musl",
  "linux-x64-musl-baseline",
  "linux-arm64-musl",
  "windows-x64",
  "windows-x64-baseline",
  "windows-arm64",
  "darwin-arm64",
  "darwin-x64",
  "darwin-x64-baseline",
]
const hosts = ["linux-arm64", "linux-x64", "win32-arm64", "win32-x64", "darwin-arm64", "darwin-x64"]
const capabilities = "omo-runtime-capabilities.json"
const keychain = "release-binary-omo-keychain"
const engines = hosts.map((host) => "desktop-engine-" + host)

function expected(name) {
  if (name === keychain) return ["omo-keychain-darwin-universal"]
  if (engines.includes(name)) {
    const host = name.slice("desktop-engine-".length)
    const windows = host.startsWith("win32-")
    const exe = windows ? ".exe" : ""
    const helpers = ["memory-file"]
    if (!host.startsWith("linux-")) helpers.push("engine-trust")
    if (windows) helpers.push("git-job")
    return [
      "senpi-desktop-engine-" + host + exe,
      ...helpers.map((h) => h + "-helper-" + host + "/omo-" + h + "-helper" + exe),
    ]
  }
  for (const target of platforms) {
    if (name !== "release-binary-" + target) continue
    const binary = "omo-" + target + (target.startsWith("windows-") ? ".exe" : "")
    return target.startsWith("darwin-") ? [binary] : [binary, capabilities]
  }
  throw Error("Unexpected artifact " + name)
}

function files(dir, prefix = "") {
  if (!lstatSync(dir).isDirectory()) throw Error("Expected directory " + dir)
  const entries = readdirSync(dir, { withFileTypes: true })
  if (!entries.length) throw Error("Empty artifact directory")
  return entries.flatMap((entry) => {
    const file = prefix + entry.name
    if (entry.isDirectory()) return files(join(dir, entry.name), file + "/")
    if (!entry.isFile()) throw Error("Expected regular file " + file)
    return file
  })
}

function sameNames(actual, allowed) {
  if (JSON.stringify(actual.toSorted()) !== JSON.stringify(allowed.toSorted()))
    throw Error("Unexpected file set: " + actual.join(", "))
}

async function digest(path) {
  if (!lstatSync(path).isFile()) throw Error("Expected a regular file")
  const hash = createHash("sha256")
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest("hex")
}

function validate(records) {
  if (!Array.isArray(records) || !records.length) throw Error("Missing release artifacts")
  const ids = new Set()
  const names = new Set()
  const digests = new Map()
  for (const { id, name, sha256 } of records) {
    if (typeof id !== "string" || !/^[1-9]\d*$/.test(id) || ids.has(id) || names.has(name))
      throw Error("Invalid or duplicate artifact")
    ids.add(id)
    names.add(name)
    sameNames(Object.keys(sha256), expected(name))
    for (const [file, value] of Object.entries(sha256)) {
      if (!/^[0-9a-f]{64}$/.test(value) || (digests.has(file) && digests.get(file) !== value))
        throw Error("Invalid or conflicting digest for " + file)
      digests.set(file, value)
    }
  }
}

const output = (key, value) => appendFileSync(process.env.GITHUB_OUTPUT, key + "=" + value + "\n")
const [command, path, id, name, source] = process.argv.slice(2)
if (command === "record") {
  const sha256 = {}
  for (const file of expected(name)) sha256[file] = await digest(join(source, file))
  const record = { id, name, sha256 }
  validate([record])
  if (!/^[\w-]+$/.test(path)) throw Error("Invalid output name")
  output(path, JSON.stringify(record))
} else if (command === "collect") {
  const needs = JSON.parse(process.env.PRODUCERS)
  const records = []
  for (const [job, { outputs, result }] of Object.entries(needs)) {
    for (const [key, value] of Object.entries(outputs)) {
      if (!value || !key.startsWith("asset-")) continue
      const record = JSON.parse(value)
      const owner =
        record.name === keychain
          ? "sign-keychain-helper"
          : record.name.startsWith("desktop-engine-")
            ? record.name.includes("-darwin-")
              ? "sign-desktop-engine-darwin"
              : "desktop-engine"
            : record.name.startsWith("release-binary-darwin-")
              ? "sign-darwin"
              : "build"
      const operator = process.env.OPERATOR_DARWIN && owner.startsWith("sign-")
      if (result !== "success" || job !== (operator ? "operator-darwin" : owner) || key !== "asset-" + record.name)
        throw Error("Unexpected producer " + job)
      records.push(record)
    }
  }
  validate(records)
  for (const required of [keychain, ...engines])
    if (!records.some((record) => record.name === required)) throw Error("Missing " + required)
  output("ids", records.map((record) => record.id).join(","))
  output("records", JSON.stringify(records))
} else if (command === "verify" || command === "stage") {
  const records = JSON.parse(process.env.RECORDS)
  validate(records)
  const single = command === "verify"
  if (single)
    sameNames(
      records.map((r) => r.name),
      [basename(path)],
    )
  else
    sameNames(
      readdirSync(path),
      records.map((r) => r.name),
    )
  const staging = new Map()
  for (const record of records) {
    const dir = single ? path : join(path, record.name)
    sameNames(files(dir), expected(record.name))
    for (const [file, sum] of Object.entries(record.sha256)) {
      const from = join(dir, file)
      if ((await digest(from)) !== sum) throw Error("Digest mismatch for " + file)
      if (!file.includes("/")) staging.set(file, from)
    }
  }
  if (!single) {
    mkdirSync(id)
    for (const [file, from] of staging) copyFileSync(from, join(id, file))
  }
} else throw Error("Expected record, collect, verify or stage")
