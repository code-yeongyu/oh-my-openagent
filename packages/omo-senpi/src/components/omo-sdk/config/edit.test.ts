import { addedDiagnostics } from "./edit"
import { afterEach, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { dirname, join } from "node:path"

import type { OmoResult } from ".."
import { currentUserSid } from "../../../../../device-service-core/src/local-api/dacl"
import { verifyExactDacl } from "../../../../../device-service-core/src/release/windows-dacl"
import { configSandbox, type ConfigSandbox, errorOf, LAUNCH, valueOf } from "./config-sandbox.test-support"
import { NODE_CONFIG_FILES } from "./files"

// The owner-only guarantee on this platform (#15784): an exact protected DACL for this user on Windows, where mode bits
// restrict nothing, and the POSIX mode elsewhere.
const ownerOnly = async (path: string, kind: "dir" | "file"): Promise<boolean> =>
  process.platform === "win32"
    ? verifyExactDacl(path, await currentUserSid(), kind)
    : (statSync(path).mode & 0o777) === (kind === "dir" ? 0o700 : 0o600)

let sandbox: ConfigSandbox
afterEach(() => sandbox.cleanup())

const OPUS_55 = `${LAUNCH.provider}/${LAUNCH.model}`
const GPT_55 = "openai/gpt-5.5"
const sha256 = (bytes: string | Buffer): string => createHash("sha256").update(bytes).digest("hex")
const EMPTY_SHA256 = sha256("")

const USER_JSONC = `// the user's omo config
{
  "categories": {
    // the quick lane
    "quick": { "model": "${OPUS_55}", "variant": "low", },
    "visual-engineering": {
      "model": "${OPUS_55}", /* kept */
    },
  },
}
`

const recordsDir = () => join(sandbox.agentDir, "omo-sdk", "config-edits")
const backupsBeside = (path: string): readonly string[] =>
  readdirSync(dirname(path)).filter((name) => name.includes(".bak."))
const codeOf = <T>(result: OmoResult<T>): string => (result.kind === "error" ? result.error.code : result.kind)

describe("config.edit", () => {
  test("#given a JSONC user file with comments and trailing commas #when one key is edited #then only that value's span changes", async () => {
    sandbox = configSandbox()
    const path = sandbox.userConfig(USER_JSONC)

    const { receipt } = valueOf(
      await sandbox.config().edit({ file: "omo_user", edits: [{ path: "categories.quick.model", value: GPT_55 }] }),
    )

    const expected = USER_JSONC.replace(`"model": "${OPUS_55}", "variant"`, `"model": "${GPT_55}", "variant"`)
    expect(readFileSync(path, "utf-8")).toBe(expected)
    expect(receipt).toEqual({
      id: expect.stringMatching(/^[0-9a-f]{32}$/),
      file: "omo_user",
      before_sha256: sha256(USER_JSONC),
      after_sha256: sha256(expected),
      changed_paths: ["categories.quick.model"],
      findings: expect.any(Array),
      created: false,
    })
    const backups = backupsBeside(path)
    expect(backups).toHaveLength(1)
    expect(backups[0]).toMatch(/^omo\.jsonc\.bak\./)
    expect(readFileSync(join(dirname(path), backups[0] ?? ""), "utf-8")).toBe(USER_JSONC)
  })

  test("#given an edit #when it writes #then the private record is mode 0600 in a 0700 directory and names the file and its backup", async () => {
    sandbox = configSandbox()
    const path = sandbox.userConfig(USER_JSONC)

    const { receipt } = valueOf(
      await sandbox.config().edit({ file: "omo_user", edits: [{ path: "categories.quick.model", value: GPT_55 }] }),
    )

    const record = join(recordsDir(), `${receipt.id}.json`)
    expect(await ownerOnly(record, "file")).toBe(true)
    expect(await ownerOnly(recordsDir(), "dir")).toBe(true)
    const stored = JSON.parse(readFileSync(record, "utf-8"))
    expect(stored).toMatchObject({
      file: "omo_user",
      target: path,
      before_sha256: receipt.before_sha256,
      after_sha256: receipt.after_sha256,
      existed: true,
      changed_paths: ["categories.quick.model"],
    })
    expect(stored.backup).toBe(join(dirname(path), backupsBeside(path)[0] ?? ""))
  })

  test("#given a 0600 engine settings file in JSONC #when a typed setting is edited and reverted #then the mode and every other byte are kept", async () => {
    sandbox = configSandbox()
    const body = `{\n  // engine\n  "retry": { "modelFallback": true, },\n  "compaction": { "enabled": true },\n}\n`
    const path = join(sandbox.agentDir, "settings.jsonc")
    writeFileSync(path, body)
    chmodSync(path, 0o600)
    // Windows keeps only a read-only bit, so the kept mode is whatever the file had before the edit.
    const mode = statSync(path).mode & 0o777
    const config = sandbox.config()

    const { receipt } = valueOf(
      await config.edit({ file: "engine_global", edits: [{ path: "engine:retry.modelFallback", value: false }] }),
    )

    expect(readFileSync(path, "utf-8")).toBe(body.replace('"modelFallback": true', '"modelFallback": false'))
    expect(statSync(path).mode & 0o777).toBe(mode)
    expect(receipt.changed_paths).toEqual(["engine:retry.modelFallback"])
    expect(valueOf(await config.revert({ receipt }))).toEqual({ reverted: true, sha256: sha256(body) })
    expect(readFileSync(path, "utf-8")).toBe(body)
    expect(statSync(path).mode & 0o777).toBe(mode)
  })

  test("#given a path of the other file kind #when it is edited #then it answers path_not_allowed and writes nothing", async () => {
    sandbox = configSandbox()
    sandbox.userConfig(USER_JSONC)
    const before = sandbox.snapshot()
    const config = sandbox.config()

    expect(
      codeOf(await config.edit({ file: "omo_user", edits: [{ path: "engine:retry.modelFallback", value: false }] })),
    ).toBe("path_not_allowed")
    expect(
      codeOf(await config.edit({ file: "engine_global", edits: [{ path: "categories.quick.model", value: GPT_55 }] })),
    ).toBe("path_not_allowed")
    expect(sandbox.snapshot()).toEqual(before)
  })

  test("#given an OpenAI model on unspecified-low #when it is not acknowledged #then it answers policy_blocked with no backup and no record; acknowledged, it writes", async () => {
    sandbox = configSandbox()
    const path = sandbox.userConfig(USER_JSONC)
    const before = sandbox.snapshot()
    const config = sandbox.config()
    const edits = [{ path: "categories.unspecified-low.model", value: GPT_55 }]

    const error = errorOf(await config.edit({ file: "omo_user", edits }))
    expect(error.code).toBe("policy_blocked")
    expect(error.details?.["findings"]).toContainEqual({
      rule: "unspecified_openai",
      severity: "block",
      path: "categories.unspecified-low.model",
    })
    expect(sandbox.snapshot()).toEqual(before)
    expect(backupsBeside(path)).toEqual([])
    expect(existsSync(recordsDir())).toBe(false)

    const { receipt } = valueOf(await config.edit({ file: "omo_user", edits, acknowledge: ["unspecified_openai"] }))
    expect(receipt.changed_paths).toEqual(["categories.unspecified-low.model"])
    expect(receipt.findings.map((finding) => finding.rule)).toContain("unspecified_openai")
    expect(backupsBeside(path)).toHaveLength(1)
  })

  test("#given a file that does not parse #when an allowlisted key is edited #then it answers invalid_config by kind and count and writes nothing", async () => {
    sandbox = configSandbox()
    sandbox.userConfig('{ "categories": ')
    const before = sandbox.snapshot()

    const error = errorOf(
      await sandbox.config().edit({ file: "omo_user", edits: [{ path: "categories.quick.model", value: GPT_55 }] }),
    )

    expect(error.code).toBe("invalid_config")
    expect(error.details).toEqual({ diagnostics: [{ kind: "parse", count: 1 }] })
    expect(sandbox.snapshot()).toEqual(before)
  })

  test("#given diagnostics before and after an edit #when they are compared #then only the ones the edit adds refuse it", () => {
    const unknown = { kind: "unknown-keys" } as const
    const parse = { kind: "parse" } as const
    expect(addedDiagnostics([unknown], [unknown])).toEqual([])
    expect(addedDiagnostics([], [unknown])).toEqual([unknown])
    expect(addedDiagnostics([unknown], [unknown, unknown])).toEqual([unknown])
    expect(addedDiagnostics([unknown], [parse])).toEqual([parse])
  })

  test("#given an unknown key the edit does not touch #when an allowlisted key is edited #then the edit writes and the unknown key stays as it was", async () => {
    sandbox = configSandbox()
    const path = sandbox.userConfig('{\n  "zz_unknown_key": 1,\n  "categories": {},\n}\n')

    const { receipt } = valueOf(
      await sandbox.config().edit({ file: "omo_user", edits: [{ path: "categories.quick.model", value: GPT_55 }] }),
    )

    expect(receipt.changed_paths).toEqual(["categories.quick.model"])
    expect(readFileSync(path, "utf-8")).toContain('"zz_unknown_key": 1,')
  })

  test("#given an engine file with a mistyped setting the edit does not touch #when another setting is edited #then the edit writes and leaves the mistyped value", async () => {
    sandbox = configSandbox()
    const path = sandbox.engineGlobal({ compaction: { enabled: "zz-not-a-boolean" } })

    const { receipt } = valueOf(
      await sandbox
        .config()
        .edit({ file: "engine_global", edits: [{ path: "engine:retry.modelFallback", value: false }] }),
    )

    expect(receipt.changed_paths).toEqual(["engine:retry.modelFallback"])
    expect(readFileSync(path, "utf-8")).toContain("zz-not-a-boolean")
  })

  test("#given a symlinked target file #when it is edited #then it answers symlink_refused and writes nothing", async () => {
    sandbox = configSandbox()
    const victim = join(sandbox.root, "victim.jsonc")
    writeFileSync(victim, USER_JSONC)
    mkdirSync(join(sandbox.home, ".omo"), { recursive: true })
    symlinkSync(victim, join(sandbox.home, ".omo", "omo.jsonc"))
    const before = sandbox.snapshot()

    const result = await sandbox
      .config()
      .edit({ file: "omo_user", edits: [{ path: "categories.quick.model", value: GPT_55 }] })

    expect(codeOf(result)).toBe("symlink_refused")
    expect(readFileSync(victim, "utf-8")).toBe(USER_JSONC)
    expect(sandbox.snapshot()).toEqual(before)
  })

  test("#given a symlinked project .omo directory #when the project file is edited #then it answers symlink_refused and writes nothing", async () => {
    sandbox = configSandbox()
    const elsewhere = join(sandbox.root, "elsewhere")
    mkdirSync(elsewhere)
    writeFileSync(join(elsewhere, "settings.json"), "{}\n")
    symlinkSync(elsewhere, join(sandbox.project, ".omo"))
    const before = sandbox.snapshot()

    const result = await sandbox
      .config()
      .edit({ file: "engine_project", edits: [{ path: "engine:retry.modelFallback", value: false }] })

    expect(codeOf(result)).toBe("symlink_refused")
    expect(sandbox.snapshot()).toEqual(before)
  })

  test("#given an edit to the value the file already holds #when it runs #then it answers unchanged with no backup and no record", async () => {
    sandbox = configSandbox()
    const path = sandbox.userConfig(USER_JSONC)
    const before = sandbox.snapshot()

    const result = await sandbox
      .config()
      .edit({ file: "omo_user", edits: [{ path: "categories.quick.model", value: OPUS_55 }] })

    expect(codeOf(result)).toBe("unchanged")
    expect(sandbox.snapshot()).toEqual(before)
    expect(backupsBeside(path)).toEqual([])
    expect(existsSync(recordsDir())).toBe(false)
  })

  test("#given a desktop launch #when the engine's global file is edited #then it answers not_editable_here and writes nothing", async () => {
    sandbox = configSandbox()
    sandbox.engineGlobal({ retry: { modelFallback: true } })
    const before = sandbox.snapshot()

    const error = errorOf(
      await sandbox
        .config({ ports: { desktopLaunch: () => true } })
        .edit({ file: "engine_global", edits: [{ path: "engine:retry.modelFallback", value: false }] }),
    )

    expect(error.code).toBe("not_editable_here")
    expect(JSON.stringify(error)).not.toContain(sandbox.root)
    expect(sandbox.snapshot()).toEqual(before)
  })

  // The port contract: the read port's stats are optional, so edit and revert take only a whole port; one without a stat
  // is never used half, which would let the loader's no-link fallback stand in for a symlink check.
  test("#given a file-system port without lstatSync #when an edit runs #then it answers internal_error and writes nothing", async () => {
    sandbox = configSandbox()
    sandbox.userConfig(USER_JSONC)
    const before = sandbox.snapshot()
    const { lstatSync: _withoutStat, ...fileSystem } = NODE_CONFIG_FILES

    const error = errorOf(
      await sandbox
        .config({ ports: { fileSystem } })
        .edit({ file: "omo_user", edits: [{ path: "categories.quick.model", value: GPT_55 }] }),
    )

    expect(error.code).toBe("internal_error")
    expect(sandbox.snapshot()).toEqual(before)
  })

  test("#given an edit #when its private record is written #then the records directory is secured before the record and the record after it", async () => {
    sandbox = configSandbox()
    sandbox.userConfig(USER_JSONC)
    const secured: string[] = []
    const fileSystem = {
      ...NODE_CONFIG_FILES,
      secure: async (path: string, kind: "dir" | "file") => {
        secured.push(`${kind}:${path.slice(recordsDir().length).replaceAll("\\", "/")}:${existsSync(path)}`)
        await NODE_CONFIG_FILES.secure(path, kind)
      },
    }

    const { receipt } = valueOf(
      await sandbox
        .config({ ports: { fileSystem } })
        .edit({ file: "omo_user", edits: [{ path: "categories.quick.model", value: GPT_55 }] }),
    )

    expect(secured).toEqual(["dir::true", `file:/${receipt.id}.json:true`])
  })
})

describe("config.revert", () => {
  test("#given an edit that created the project file #when it is reverted #then the file is removed", async () => {
    sandbox = configSandbox()
    const config = sandbox.config()
    const path = join(sandbox.project, ".omo", "omo.jsonc")

    const { receipt } = valueOf(
      await config.edit({
        file: "omo_project",
        edits: [{ path: "categories.visual-engineering.model", value: OPUS_55 }],
      }),
    )
    expect(receipt.created).toBe(true)
    expect(receipt.before_sha256).toBe(EMPTY_SHA256)
    expect(sha256(readFileSync(path))).toBe(receipt.after_sha256)

    expect(valueOf(await config.revert({ receipt }))).toEqual({ reverted: true, sha256: EMPTY_SHA256 })
    expect(existsSync(path)).toBe(false)
  })

  test("#given an edit #when it is reverted #then the file's digest is the one before the edit", async () => {
    sandbox = configSandbox()
    const path = sandbox.userConfig(USER_JSONC)
    const config = sandbox.config()
    const { receipt } = valueOf(
      await config.edit({
        file: "omo_user",
        edits: [{ path: "categories.visual-engineering.model", value: GPT_55 }],
      }),
    )

    expect(valueOf(await config.revert({ receipt }))).toEqual({ reverted: true, sha256: receipt.before_sha256 })
    expect(sha256(readFileSync(path))).toBe(receipt.before_sha256)
  })

  test("#given a hand change after the edit #when it is reverted #then it answers changed_since_edit with both digests and keeps the hand's bytes", async () => {
    sandbox = configSandbox()
    const path = sandbox.userConfig(USER_JSONC)
    const config = sandbox.config()
    const { receipt } = valueOf(
      await config.edit({ file: "omo_user", edits: [{ path: "categories.quick.model", value: GPT_55 }] }),
    )
    const hand = `${readFileSync(path, "utf-8")}// a hand edit\n`
    writeFileSync(path, hand)

    const error = errorOf(await config.revert({ receipt }))

    expect(error.code).toBe("changed_since_edit")
    expect(error.details).toEqual({ expected_sha256: receipt.after_sha256, actual_sha256: sha256(hand) })
    expect(readFileSync(path, "utf-8")).toBe(hand)
  })

  test("#given the edited file replaced by another inode with the same bytes #when it is reverted #then it answers changed_since_edit and writes nothing", async () => {
    sandbox = configSandbox()
    const path = sandbox.userConfig(USER_JSONC)
    const config = sandbox.config()
    const { receipt } = valueOf(
      await config.edit({ file: "omo_user", edits: [{ path: "categories.quick.model", value: GPT_55 }] }),
    )
    const edited = readFileSync(path)
    const inode = lstatSync(path).ino
    writeFileSync(`${path}.swap`, edited)
    renameSync(`${path}.swap`, path)
    expect(lstatSync(path).ino).not.toBe(inode)
    const before = sandbox.snapshot()

    const error = errorOf(await config.revert({ receipt }))

    expect(error.code).toBe("changed_since_edit")
    expect(error.details).toEqual({ expected_sha256: receipt.after_sha256, actual_sha256: receipt.after_sha256 })
    expect(sandbox.snapshot()).toEqual(before)
  })

  test("#given the edited file replaced by a symlink #when it is reverted #then it answers symlink_refused and writes nothing", async () => {
    sandbox = configSandbox()
    const path = sandbox.userConfig(USER_JSONC)
    const config = sandbox.config()
    const { receipt } = valueOf(
      await config.edit({ file: "omo_user", edits: [{ path: "categories.quick.model", value: GPT_55 }] }),
    )
    const victim = join(sandbox.root, "victim.jsonc")
    writeFileSync(victim, readFileSync(path))
    rmSync(path)
    symlinkSync(victim, path)
    const before = sandbox.snapshot()

    expect(codeOf(await config.revert({ receipt }))).toBe("symlink_refused")
    expect(sandbox.snapshot()).toEqual(before)
    expect(lstatSync(path).isSymbolicLink()).toBe(true)
  })

  test("#given the backup removed #when it is reverted #then it answers backup_missing and the file is untouched", async () => {
    sandbox = configSandbox()
    const path = sandbox.userConfig(USER_JSONC)
    const config = sandbox.config()
    const { receipt } = valueOf(
      await config.edit({ file: "omo_user", edits: [{ path: "categories.quick.model", value: GPT_55 }] }),
    )
    for (const name of backupsBeside(path)) rmSync(join(dirname(path), name))
    const edited = readFileSync(path, "utf-8")

    expect(codeOf(await config.revert({ receipt }))).toBe("backup_missing")
    expect(readFileSync(path, "utf-8")).toBe(edited)
  })

  test("#given the backup changed #when it is reverted #then it answers backup_mismatch and the file is untouched", async () => {
    sandbox = configSandbox()
    const path = sandbox.userConfig(USER_JSONC)
    const config = sandbox.config()
    const { receipt } = valueOf(
      await config.edit({ file: "omo_user", edits: [{ path: "categories.quick.model", value: GPT_55 }] }),
    )
    for (const name of backupsBeside(path)) writeFileSync(join(dirname(path), name), "{}\n")
    const edited = readFileSync(path, "utf-8")

    expect(codeOf(await config.revert({ receipt }))).toBe("backup_mismatch")
    expect(readFileSync(path, "utf-8")).toBe(edited)
  })

  test.each([
    ["a well-formed id with no record", "0".repeat(32)],
    ["a malformed id", "../x"],
  ])("#given %s #when it is reverted #then it answers receipt_not_found", async (_label, id) => {
    sandbox = configSandbox()
    const receipt = {
      id,
      file: "omo_user" as const,
      before_sha256: EMPTY_SHA256,
      after_sha256: EMPTY_SHA256,
      changed_paths: [],
      findings: [],
      created: false,
    }

    const error = errorOf(await sandbox.config().revert({ receipt }))

    expect(error.code).toBe("receipt_not_found")
    expect(JSON.stringify(error)).not.toContain("../x")
  })

  test("#given a receipt with a tampered digest #when it is reverted #then it answers receipt_mismatch and the file is untouched", async () => {
    sandbox = configSandbox()
    const path = sandbox.userConfig(USER_JSONC)
    const config = sandbox.config()
    const { receipt } = valueOf(
      await config.edit({ file: "omo_user", edits: [{ path: "categories.quick.model", value: GPT_55 }] }),
    )
    const edited = readFileSync(path, "utf-8")

    expect(codeOf(await config.revert({ receipt: { ...receipt, before_sha256: "0".repeat(64) } }))).toBe(
      "receipt_mismatch",
    )
    expect(codeOf(await config.revert({ receipt: { ...receipt, file: "omo_project" } }))).toBe("receipt_mismatch")
    expect(readFileSync(path, "utf-8")).toBe(edited)
  })
})

// Security contract (the security owner's ruling) for the edit surface: a refusal or a receipt names no key outside the
// allowlist, no value that fails its shape, no file path and no backup name.
describe("config.edit security contract", () => {
  const CANARY = "sk-ant-api03-CANARYTOKEN0123456789"

  test("#given keys outside the allowlist and a credential-shaped model #when they are edited and reverted #then no answer carries a canary, the sandbox path or a backup name", async () => {
    sandbox = configSandbox()
    sandbox.userConfig(USER_JSONC)
    sandbox.engineGlobal({ retry: { modelFallback: true } })
    const config = sandbox.config()
    const answers: unknown[] = []

    for (const path of [
      "categories.quick.apiKey",
      "providers.x.apiKey",
      "agents.explore.prompt_append",
      "categories.zz-canary-category.model",
    ]) {
      const result = await config.edit({ file: "omo_user", edits: [{ path, value: CANARY }] })
      expect(codeOf(result)).toBe("path_not_allowed")
      answers.push(result)
    }
    const invalid = await config.edit({ file: "omo_user", edits: [{ path: "categories.quick.model", value: CANARY }] })
    expect(codeOf(invalid)).toBe("invalid_value")
    answers.push(invalid)

    const edited = valueOf(
      await config.edit({ file: "omo_user", edits: [{ path: "categories.quick.model", value: GPT_55 }] }),
    )
    const engine = valueOf(
      await config.edit({ file: "engine_global", edits: [{ path: "engine:retry.modelFallback", value: false }] }),
    )
    answers.push(edited, engine)
    answers.push(await config.revert({ receipt: { ...edited.receipt, after_sha256: "0".repeat(64) } }))
    answers.push(await config.revert({ receipt: { ...edited.receipt, id: "../CANARY" } }))
    answers.push(await config.revert({ receipt: edited.receipt }), await config.revert({ receipt: engine.receipt }))

    const text = JSON.stringify(answers)
    expect({
      canaries: text.match(/CANARY[\w-]*/gi) ?? [],
      path: text.includes(sandbox.root),
      backup: text.includes(".bak."),
    }).toEqual({ canaries: [], path: false, backup: false })
  })
})
