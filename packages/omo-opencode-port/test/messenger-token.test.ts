// given / when / then
import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DoriSdkError, type DoriSdkErrorKind } from "../src/kernel/dori-helpers.ts"
import {
  configuredRefStatus,
  isLiteralTokenLike,
  loadTokenFile,
  loadTokenFromRef,
  resolveTokenRef,
  TOKEN_FILE_DEFAULT_MODE,
  TOKEN_FILE_MAX_BYTES,
  TOKEN_REF_LITERAL_MAX_LENGTH,
  TOKEN_REF_REDACTED,
  type TokenRef,
} from "../src/features/messenger-token.ts"

const SENTINEL = "SENTINEL-SECRET-VALUE-7f3a9c51-do-not-echo-0123456789"

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function writeTokenFile(dir: string, name: string, content: string, mode = 0o600): string {
  const path = join(dir, name)
  writeFileSync(path, content, { encoding: "utf8", mode })
  chmodSync(path, mode)
  return path
}

function modeBits(path: string): number {
  return statSync(path).mode & 0o7777
}

function formatMode(mode: number): string {
  return `0o${(mode & 0o7777).toString(8).padStart(3, "0")}`
}

function capture(fn: () => unknown): unknown {
  try {
    fn()
  } catch (err) {
    return err
  }
  return undefined
}

function expectDoriError(err: unknown, kind: DoriSdkErrorKind, code: string): DoriSdkError {
  if (!(err instanceof DoriSdkError)) throw new Error(`expected a DoriSdkError, got ${String(err)}`)
  expect(err.kind).toBe(kind)
  expect(err.code).toBe(code)
  expect(err.message.trim()).not.toBe("")
  expect(err.hint.trim()).not.toBe("")
  return err
}

function expectNoSentinelInError(err: DoriSdkError): void {
  expect(JSON.stringify(err)).not.toContain(SENTINEL)
  expect(err.message).not.toContain(SENTINEL)
  expect(err.hint).not.toContain(SENTINEL)
  if (err.details !== undefined) expect(JSON.stringify(err.details)).not.toContain(SENTINEL)
}

describe("resolveTokenRef valid grammar", () => {
  const longName = "A".repeat(128)
  const validCases: Array<[string, TokenRef]> = [
    ["env:FOO", { kind: "env", name: "FOO" }],
    ["env:_A1", { kind: "env", name: "_A1" }],
    [`env:${longName}`, { kind: "env", name: longName }],
    ["file:/tmp/opencode-port-token.txt", { kind: "file", path: "/tmp/opencode-port-token.txt" }],
    ["file:relative/token.txt", { kind: "file", path: "relative/token.txt" }],
    ["file:./token.txt", { kind: "file", path: "./token.txt" }],
    ["file:~/token.txt", { kind: "file", path: "~/token.txt" }],
    ["file:C:\\tokens\\messenger.txt", { kind: "file", path: "C:\\tokens\\messenger.txt" }],
  ]

  for (const [ref, expected] of validCases) {
    test(`#given valid ref ${ref} #when resolveTokenRef runs #then it returns the exact discriminated shape`, () => {
      // given / when
      const result = resolveTokenRef(ref)
      // then
      expect(result).toEqual(expected)
    })
  }
})

describe("resolveTokenRef invalid env grammar", () => {
  const invalidCases: Array<[string, string]> = [
    ["empty env name", "env:"],
    ["digit leading name", "env:1ABC"],
    ["dash in name", "env:FOO-BAR"],
    ["space in name", "env:FOO BAR"],
    ["dot in name", "env:FOO.BAR"],
    ["name over 128 chars", `env:${"A".repeat(129)}`],
    ["newline in name", "env:FOO\nBAR"],
  ]

  for (const [label, ref] of invalidCases) {
    test(`#given env ref with ${label} #when resolveTokenRef runs #then it refuses token_ref_invalid_env`, () => {
      // given / when
      const err = capture(() => resolveTokenRef(ref))
      // then
      expectDoriError(err, "usage", "token_ref_invalid_env")
    })
  }
})

describe("resolveTokenRef invalid file grammar", () => {
  const invalidCases: Array<[string, string]> = [
    ["empty file path", "file:"],
    ["bare root path", "file:/"],
    ["space in path", "file:/tmp/my token"],
    ["tab in path", "file:/tmp/token\t"],
    ["parent traversal segment", "file:/tmp/../token"],
    ["leading parent traversal", "file:../token"],
    ["leading dash", "file:-token"],
    ["protocol-relative path", "file://host/token"],
    ["url form", "file:https://example.invalid/token"],
    ["query suffix", "file:/tmp/token?x=1"],
    ["fragment suffix", "file:/tmp/token#frag"],
  ]

  for (const [label, ref] of invalidCases) {
    test(`#given file ref with ${label} #when resolveTokenRef runs #then it refuses token_ref_invalid_file`, () => {
      // given / when
      const err = capture(() => resolveTokenRef(ref))
      // then
      expectDoriError(err, "usage", "token_ref_invalid_file")
    })
  }
})

describe("resolveTokenRef missing prefix and literal refusals", () => {
  const missingPrefixCases: Array<[string, string]> = [
    ["bare env style word", "FOO"],
    ["absolute path without prefix", "/tmp/token"],
    ["relative file name", "token.txt"],
    ["dot relative path", "./token"],
    ["tilde path without prefix", "~/token"],
  ]

  for (const [label, ref] of missingPrefixCases) {
    test(`#given no-prefix ref (${label}) #when resolveTokenRef runs #then it refuses token_ref_missing_prefix`, () => {
      // given / when
      const err = capture(() => resolveTokenRef(ref))
      // then
      const doriErr = expectDoriError(err, "usage", "token_ref_missing_prefix")
      expect(doriErr.hint).toContain("env:NAME")
      expect(doriErr.hint).toContain("file:<path>")
    })
  }

  const literalCases: Array<[string, string]> = [
    ["sentinel value", SENTINEL],
    ["openai style key", `sk-${"a".repeat(24)}`],
    ["github classic pat", `ghp_${"b".repeat(24)}`],
    ["bearer token", "Bearer abcdefghijklmnop"],
    ["jwt shape", `eyJ${"a".repeat(10)}.${"b".repeat(10)}.${"c".repeat(10)}`],
    ["private key header", "-----BEGIN OPENSSH PRIVATE KEY-----"],
    ["opaque body over 32 chars", "xK9".repeat(14)],
    ["value over 256 chars", "x".repeat(300)],
  ]

  for (const [label, ref] of literalCases) {
    test(`#given literal-looking value (${label}) #when resolveTokenRef runs #then it refuses token_ref_literal and echoes nothing`, () => {
      // given / when
      const err = capture(() => resolveTokenRef(ref))
      // then
      const doriErr = expectDoriError(err, "usage", "token_ref_literal")
      expect(doriErr.hint).toContain("env:NAME")
      expect(JSON.stringify(doriErr)).not.toContain(ref)
      expect(doriErr.message).not.toContain(ref)
    })
  }

  const emptyCases: Array<[string, string]> = [
    ["empty string", ""],
    ["spaces only", "   "],
    ["newline and tab only", "\n\t"],
  ]

  for (const [label, ref] of emptyCases) {
    test(`#given ${label} ref #when resolveTokenRef runs #then it refuses token_ref_empty`, () => {
      // given / when
      const err = capture(() => resolveTokenRef(ref))
      // then
      expectDoriError(err, "usage", "token_ref_empty")
    })
  }

  test("#given the literal heuristic inputs #when isLiteralTokenLike runs #then it separates token-shaped values from refs and short words", () => {
    // given / when / then
    expect(isLiteralTokenLike(SENTINEL)).toBe(true)
    expect(isLiteralTokenLike(`sk-${"a".repeat(24)}`)).toBe(true)
    expect(isLiteralTokenLike("env:FOO")).toBe(false)
    expect(isLiteralTokenLike("file:/tmp/token.txt")).toBe(false)
    expect(isLiteralTokenLike("FOO")).toBe(false)
    expect(isLiteralTokenLike("/tmp/token")).toBe(false)
  })
})

describe("loadTokenFile valid loads", () => {
  test("#given a 0600 file with internal spaces and a trailing newline #when loadTokenFile runs #then it returns the exact token without the newline", () => {
    // given
    const dir = makeTempDir("omo-token-")
    const path = writeTokenFile(dir, "token.txt", "tok en with spaces\n")
    // when
    const token = loadTokenFile(path)
    // then
    expect(token).toBe("tok en with spaces")
  })

  test("#given a 0600 file ending in CRLF #when loadTokenFile runs #then exactly that CRLF sequence is trimmed", () => {
    // given
    const dir = makeTempDir("omo-token-")
    const path = writeTokenFile(dir, "token.txt", "abc\r\n")
    // when / then
    expect(loadTokenFile(path)).toBe("abc")
  })

  test("#given a 0600 file ending in CR only #when loadTokenFile runs #then that CR is trimmed", () => {
    // given
    const dir = makeTempDir("omo-token-")
    const path = writeTokenFile(dir, "token.txt", "abc\r")
    // when / then
    expect(loadTokenFile(path)).toBe("abc")
  })

  test("#given a 0600 file ending in two newlines #when loadTokenFile runs #then only one newline sequence is trimmed", () => {
    // given
    const dir = makeTempDir("omo-token-")
    const path = writeTokenFile(dir, "token.txt", "abc\n\n")
    const crlfPath = writeTokenFile(dir, "token-crlf.txt", "abc\r\n\r\n")
    // when / then
    expect(loadTokenFile(path)).toBe("abc\n")
    expect(loadTokenFile(crlfPath)).toBe("abc\r\n")
  })

  test("#given a 0600 file without trailing newline and with edge spaces #when loadTokenFile runs #then spaces are preserved verbatim", () => {
    // given
    const dir = makeTempDir("omo-token-")
    const path = writeTokenFile(dir, "token.txt", " abc ")
    // when / then
    expect(loadTokenFile(path)).toBe(" abc ")
  })

  test("#given a file whose actual mode is passed as expectedMode #when loadTokenFile runs #then it loads, and the default mode refuses it naming both modes", () => {
    // given
    const dir = makeTempDir("omo-token-")
    const path = writeTokenFile(dir, "token.txt", "custom-mode-token\n", 0o640)
    const actual = modeBits(path)
    // when
    const token = loadTokenFile(path, { expectedMode: actual })
    // then
    expect(token).toBe("custom-mode-token")
    if (actual !== TOKEN_FILE_DEFAULT_MODE) {
      const err = expectDoriError(capture(() => loadTokenFile(path)), "wrong_state", "token_file_wrong_mode")
      expect(err.details).toEqual({ path, expectedMode: "0o600", actualMode: formatMode(actual) })
    }
  })
})

describe("loadTokenFile refusals", () => {
  test("#given a missing file #when loadTokenFile runs #then it refuses token_file_not_found naming only the path", () => {
    // given
    const dir = makeTempDir("omo-token-")
    const path = join(dir, "missing-token.txt")
    // when
    const err = expectDoriError(capture(() => loadTokenFile(path)), "not_found", "token_file_not_found")
    // then
    expect(err.details).toEqual({ path })
    expect(err.message).toContain(path)
  })

  test("#given a directory as the token path #when loadTokenFile runs #then it refuses token_file_not_regular", () => {
    // given
    const dir = makeTempDir("omo-token-")
    const path = join(dir, "token-dir")
    mkdirSync(path)
    // when
    const err = expectDoriError(capture(() => loadTokenFile(path)), "wrong_state", "token_file_not_regular")
    // then
    expect(err.details).toEqual({ path })
  })

  test("#given a 0644 file holding the sentinel #when loadTokenFile runs #then it refuses token_file_wrong_mode naming expected and actual octal, never the content", () => {
    // given
    const dir = makeTempDir("omo-token-")
    const path = writeTokenFile(dir, "token.txt", `${SENTINEL}\n`, 0o644)
    const actual = modeBits(path)
    // when
    const err = expectDoriError(capture(() => loadTokenFile(path)), "wrong_state", "token_file_wrong_mode")
    // then
    expect(err.message).toContain("0o600")
    expect(err.message).toContain(formatMode(actual))
    expect(err.details).toEqual({ path, expectedMode: "0o600", actualMode: formatMode(actual) })
    expectNoSentinelInError(err)
  })

  test("#given an empty file #when loadTokenFile runs #then it refuses token_file_empty", () => {
    // given
    const dir = makeTempDir("omo-token-")
    const path = writeTokenFile(dir, "token.txt", "")
    // when
    const err = expectDoriError(capture(() => loadTokenFile(path)), "wrong_state", "token_file_empty")
    // then
    expect(err.details).toEqual({ path })
  })

  test("#given a whitespace-only file #when loadTokenFile runs #then it refuses token_file_empty", () => {
    // given
    const dir = makeTempDir("omo-token-")
    const path = writeTokenFile(dir, "token.txt", "  \n\t\n")
    // when
    const err = expectDoriError(capture(() => loadTokenFile(path)), "wrong_state", "token_file_empty")
    // then
    expect(err.details).toEqual({ path })
  })

  test("#given a file over the byte cap #when loadTokenFile runs #then it refuses token_file_too_large without content", () => {
    // given
    const dir = makeTempDir("omo-token-")
    const path = writeTokenFile(dir, "token.txt", "x".repeat(70000))
    // when
    const err = expectDoriError(capture(() => loadTokenFile(path)), "wrong_state", "token_file_too_large")
    // then
    expect(err.details).toEqual({ path, maxBytes: 65536 })
    expect(TOKEN_FILE_MAX_BYTES).toBe(65536)
  })

  test("#given a file containing a NUL byte after the sentinel #when loadTokenFile runs #then it refuses token_file_invalid_content and echoes nothing", () => {
    // given
    const dir = makeTempDir("omo-token-")
    const path = writeTokenFile(dir, "token.txt", `${SENTINEL}\0tail`)
    // when
    const err = expectDoriError(capture(() => loadTokenFile(path)), "wrong_state", "token_file_invalid_content")
    // then
    expect(err.details).toEqual({ path })
    expectNoSentinelInError(err)
  })

  test("#given empty and traversal paths #when loadTokenFile runs #then it refuses token_file_invalid_path", () => {
    // given / when
    const emptyErr = capture(() => loadTokenFile(""))
    const traversalErr = capture(() => loadTokenFile("/tmp/../token"))
    // then
    expectDoriError(emptyErr, "usage", "token_file_invalid_path")
    expectDoriError(traversalErr, "usage", "token_file_invalid_path")
  })

  test("#given out-of-range expectedMode values #when loadTokenFile runs #then it refuses token_file_invalid_expected_mode", () => {
    // given
    const dir = makeTempDir("omo-token-")
    const path = writeTokenFile(dir, "token.txt", "abc\n")
    // when
    const negativeErr = capture(() => loadTokenFile(path, { expectedMode: -1 }))
    const fractionalErr = capture(() => loadTokenFile(path, { expectedMode: 0o600 + 0.5 }))
    const oversizedErr = capture(() => loadTokenFile(path, { expectedMode: 0o10000 }))
    // then
    expectDoriError(negativeErr, "usage", "token_file_invalid_expected_mode")
    expectDoriError(fractionalErr, "usage", "token_file_invalid_expected_mode")
    expectDoriError(oversizedErr, "usage", "token_file_invalid_expected_mode")
  })

  test("#given an injected stat with a foreign uid #when loadTokenFile runs #then it refuses token_file_wrong_owner naming uids only, never the content", () => {
    // given
    const dir = makeTempDir("omo-token-")
    const path = writeTokenFile(dir, "token.txt", `${SENTINEL}\n`)
    const foreignStat = { isFile: () => true, mode: 0o600, uid: 111111, size: 8 }
    // when
    const err = expectDoriError(
      capture(() => loadTokenFile(path, { fs: { lstatSync: () => foreignStat, getuid: () => 222222 } })),
      "wrong_state",
      "token_file_wrong_owner",
    )
    // then
    expect(err.details).toEqual({ path, expectedUid: 222222, actualUid: 111111 })
    expectNoSentinelInError(err)
  })

  test("#given getuid is unavailable (explicit null) #when loadTokenFile runs #then the owner check is skipped and the token loads", () => {
    // given
    const dir = makeTempDir("omo-token-")
    const path = writeTokenFile(dir, "token.txt", "skip-owner-token\n")
    const foreignStat = { isFile: () => true, mode: 0o600, uid: 111111, size: 17 }
    // when
    const token = loadTokenFile(path, {
      fs: { lstatSync: () => foreignStat, fstatSync: () => foreignStat, getuid: null },
    })
    // then
    expect(token).toBe("skip-owner-token")
  })

  test("#given the exported constants #when inspected #then they pin the 0600 default, the 64 KiB cap, and the 256 literal ceiling", () => {
    // given / when / then
    expect(TOKEN_FILE_DEFAULT_MODE).toBe(0o600)
    expect(TOKEN_FILE_MAX_BYTES).toBe(65536)
    expect(TOKEN_REF_LITERAL_MAX_LENGTH).toBe(256)
    expect(TOKEN_REF_REDACTED).toBe("<redacted>")
  })
})

describe("loadTokenFromRef", () => {
  test("#given an env ref set in the injected env #when loadTokenFromRef runs #then it returns the value verbatim", () => {
    // given / when / then
    expect(loadTokenFromRef("env:MY_TOKEN", { MY_TOKEN: "env value with spaces" })).toBe("env value with spaces")
  })

  test("#given an env ref with no env argument #when loadTokenFromRef runs #then it reads process.env", () => {
    // given
    const name = "OMO_PORT_TEST_TOKEN_DEFAULT_ENV"
    process.env[name] = "from-process-env"
    try {
      // when / then
      expect(loadTokenFromRef(`env:${name}`)).toBe("from-process-env")
    } finally {
      delete process.env[name]
    }
  })

  test("#given an unset env var while another var holds the sentinel #when loadTokenFromRef runs #then it refuses token_env_not_found naming the variable only", () => {
    // given
    const env = { OTHER_TOKEN: SENTINEL }
    // when
    const err = expectDoriError(
      capture(() => loadTokenFromRef("env:MISSING_TOKEN", env)),
      "not_found",
      "token_env_not_found",
    )
    // then
    expect(err.details).toEqual({ name: "MISSING_TOKEN" })
    expect(err.message).toContain("MISSING_TOKEN")
    expectNoSentinelInError(err)
  })

  test("#given an empty env var #when loadTokenFromRef runs #then it refuses token_env_empty naming the variable", () => {
    // given / when
    const err = expectDoriError(
      capture(() => loadTokenFromRef("env:EMPTY_TOKEN", { EMPTY_TOKEN: "" })),
      "not_found",
      "token_env_empty",
    )
    // then
    expect(err.details).toEqual({ name: "EMPTY_TOKEN" })
  })

  test("#given a whitespace-only env var #when loadTokenFromRef runs #then it refuses token_env_empty naming the variable", () => {
    // given / when
    const err = expectDoriError(
      capture(() => loadTokenFromRef("env:BLANK_TOKEN", { BLANK_TOKEN: " \t " })),
      "not_found",
      "token_env_empty",
    )
    // then
    expect(err.details).toEqual({ name: "BLANK_TOKEN" })
  })

  test("#given a file ref to a valid 0600 token file #when loadTokenFromRef runs #then it returns the trimmed token", () => {
    // given
    const dir = makeTempDir("omo-token-")
    const path = writeTokenFile(dir, "token.txt", "file-ref-token\n")
    // when / then
    expect(loadTokenFromRef(`file:${path}`, {})).toBe("file-ref-token")
  })

  test("#given a file ref to a wrong-mode file holding the sentinel #when loadTokenFromRef runs #then the refusal carries no content", () => {
    // given
    const dir = makeTempDir("omo-token-")
    const path = writeTokenFile(dir, "token.txt", `${SENTINEL}\n`, 0o644)
    // when
    const err = expectDoriError(
      capture(() => loadTokenFromRef(`file:${path}`, {})),
      "wrong_state",
      "token_file_wrong_mode",
    )
    // then
    expectNoSentinelInError(err)
  })

  test("#given a literal sentinel as the ref #when loadTokenFromRef runs #then it refuses token_ref_literal and echoes nothing", () => {
    // given / when
    const err = expectDoriError(capture(() => loadTokenFromRef(SENTINEL, {})), "usage", "token_ref_literal")
    // then
    expectNoSentinelInError(err)
  })
})

describe("configuredRefStatus", () => {
  test("#given env refs set, unset, empty, and whitespace-only #when configuredRefStatus runs #then only the set one reports configured", () => {
    // given
    const env = { SET_TOKEN: "present", EMPTY_TOKEN: "", BLANK_TOKEN: "  " }
    // when
    const status = configuredRefStatus(
      ["env:SET_TOKEN", "env:UNSET_TOKEN", "env:EMPTY_TOKEN", "env:BLANK_TOKEN"],
      env,
    )
    // then
    expect(status).toEqual([
      { ref: "env:SET_TOKEN", kind: "env", configured: true },
      { ref: "env:UNSET_TOKEN", kind: "env", configured: false },
      { ref: "env:EMPTY_TOKEN", kind: "env", configured: false },
      { ref: "env:BLANK_TOKEN", kind: "env", configured: false },
    ])
    for (const row of status) expect("invalid" in row).toBe(false)
  })

  test("#given a present 0600 file holding the sentinel #when configuredRefStatus runs #then it reports configured without reading the value", () => {
    // given
    const dir = makeTempDir("omo-token-")
    const path = writeTokenFile(dir, "token.txt", `${SENTINEL}\n`)
    const ref = `file:${path}`
    // when
    const status = configuredRefStatus([ref], {})
    // then
    expect(status).toEqual([{ ref, kind: "file", configured: true }])
    expect(JSON.stringify(status)).not.toContain(SENTINEL)
  })

  test("#given a present file #when configuredRefStatus runs with an open that throws #then stat alone decides and no read is attempted", () => {
    // given
    const dir = makeTempDir("omo-token-")
    const path = writeTokenFile(dir, "token.txt", `${SENTINEL}\n`)
    const ref = `file:${path}`
    // when
    const status = configuredRefStatus([ref], {}, {
      fs: {
        openSync: () => {
          throw new Error("open must not be called")
        },
        readSync: () => {
          throw new Error("read must not be called")
        },
      },
    })
    // then
    expect(status).toEqual([{ ref, kind: "file", configured: true }])
    expect(JSON.stringify(status)).not.toContain(SENTINEL)
  })

  test("#given a wrong-mode file #when configuredRefStatus runs #then it reports not configured with no invalid flag", () => {
    // given
    const dir = makeTempDir("omo-token-")
    const path = writeTokenFile(dir, "token.txt", "abc\n", 0o644)
    const ref = `file:${path}`
    // when
    const status = configuredRefStatus([ref], {})
    // then
    expect(status).toEqual([{ ref, kind: "file", configured: false }])
    expect("invalid" in status[0]!).toBe(false)
  })

  test("#given a missing file and a directory #when configuredRefStatus runs #then both report not configured as file kind", () => {
    // given
    const dir = makeTempDir("omo-token-")
    const missingRef = `file:${join(dir, "missing.txt")}`
    const dirPath = join(dir, "token-dir")
    mkdirSync(dirPath)
    const dirRef = `file:${dirPath}`
    // when
    const status = configuredRefStatus([missingRef, dirRef], {})
    // then
    expect(status).toEqual([
      { ref: missingRef, kind: "file", configured: false },
      { ref: dirRef, kind: "file", configured: false },
    ])
  })

  test("#given invalid refs #when configuredRefStatus runs #then they report kind null with invalid true, and a literal ref is redacted", () => {
    // given / when
    const status = configuredRefStatus(["bogus", "env:1BAD", SENTINEL], {})
    // then
    expect(status).toEqual([
      { ref: "bogus", kind: null, configured: false, invalid: true },
      { ref: "env:1BAD", kind: null, configured: false, invalid: true },
      { ref: TOKEN_REF_REDACTED, kind: null, configured: false, invalid: true },
    ])
    expect(JSON.stringify(status)).not.toContain(SENTINEL)
  })

  test("#given a present 0600 file with an invalid expectedMode #when configuredRefStatus runs #then it fails closed as not configured", () => {
    // given
    const dir = makeTempDir("omo-token-")
    const path = writeTokenFile(dir, "token.txt", "abc\n")
    const ref = `file:${path}`
    // when
    const status = configuredRefStatus([ref], {}, { expectedMode: -1 })
    // then
    expect(status).toEqual([{ ref, kind: "file", configured: false }])
  })

  test("#given mixed refs #when configuredRefStatus runs #then row order follows input order", () => {
    // given
    const dir = makeTempDir("omo-token-")
    const path = writeTokenFile(dir, "token.txt", "abc\n")
    const fileRef = `file:${path}`
    // when
    const status = configuredRefStatus([fileRef, "env:SET_TOKEN", "bogus"], { SET_TOKEN: "present" })
    // then
    expect(status.map((row) => row.ref)).toEqual([fileRef, "env:SET_TOKEN", "bogus"])
    expect(status.map((row) => row.configured)).toEqual([true, true, false])
  })
})
