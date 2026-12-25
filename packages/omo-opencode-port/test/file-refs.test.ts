// given / when / then
import { describe, expect, test } from "bun:test"
import { DoriSdkError } from "../src/kernel/dori-helpers.ts"
import {
  atomicWriteRemoteFile,
  fetchAllVerified,
  parseFileRef,
  rangedFetch,
  sha256Hex,
  type ByteRange,
  type ParsedFileRef,
  type RemoteFileStat,
  type RemoteFileTransport,
} from "../src/features/file-refs.ts"

const encoder = new TextEncoder()
const decoder = new TextDecoder()
const enc = (text: string): Uint8Array => encoder.encode(text)
const dec = (bytes: Uint8Array): string => decoder.decode(bytes)

const HEX64 = "a".repeat(64)
const HEX64_UPPER = "ABCDEF0123456789".repeat(4)

function refString(remote: string, path: string, sha256: string = HEX64): string {
  return `doriterm://file/${remote}/${path}?sha256=${sha256}`
}

function capture(fn: () => unknown): unknown {
  try {
    fn()
  } catch (err) {
    return err
  }
  return undefined
}

async function captureAsync(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn()
  } catch (err) {
    return err
  }
  return undefined
}

function expectUsageRefusal(err: unknown, code: string): void {
  expect(err).toBeInstanceOf(DoriSdkError)
  const sdkErr = err as DoriSdkError
  expect(sdkErr.kind).toBe("usage")
  expect(sdkErr.code).toBe(code)
  expect(sdkErr.retryable).toBe(false)
  expect(sdkErr.message.trim()).not.toBe("")
  expect(sdkErr.hint.trim()).not.toBe("")
}

type TransportCall =
  | { method: "stat"; remote: string; path: string }
  | { method: "putPart"; remote: string; path: string; tmpPath: string; bytes: Uint8Array }
  | { method: "rename"; remote: string; tmpPath: string; path: string }
  | { method: "read"; remote: string; path: string; range?: ByteRange }

function makeFakeTransport(
  initialFiles: Record<string, Uint8Array> = {},
  hooks: { read?: (remote: string, path: string, range?: ByteRange) => Uint8Array } = {},
): { transport: RemoteFileTransport; calls: TransportCall[]; files: Map<string, Uint8Array> } {
  const calls: TransportCall[] = []
  const files = new Map<string, Uint8Array>()
  for (const [key, bytes] of Object.entries(initialFiles)) files.set(key, new Uint8Array(bytes))
  const keyOf = (remote: string, path: string): string => `${remote}\n${path}`
  const transport: RemoteFileTransport = {
    async stat(remote: string, path: string): Promise<RemoteFileStat> {
      calls.push({ method: "stat", remote, path })
      const found = files.get(keyOf(remote, path))
      return found === undefined ? { exists: false } : { exists: true, size: found.length }
    },
    async putPart(remote: string, path: string, tmpPath: string, bytes: Uint8Array): Promise<void> {
      calls.push({ method: "putPart", remote, path, tmpPath, bytes: new Uint8Array(bytes) })
      files.set(keyOf(remote, tmpPath), new Uint8Array(bytes))
    },
    async rename(remote: string, tmpPath: string, path: string): Promise<void> {
      calls.push({ method: "rename", remote, tmpPath, path })
      const bytes = files.get(keyOf(remote, tmpPath))
      if (bytes === undefined) throw new Error(`rename source missing: ${tmpPath}`)
      files.delete(keyOf(remote, tmpPath))
      files.set(keyOf(remote, path), bytes)
    },
    async read(remote: string, path: string, range?: ByteRange): Promise<Uint8Array> {
      calls.push({
        method: "read",
        remote,
        path,
        ...(range !== undefined ? { range: { offset: range.offset, length: range.length } } : {}),
      })
      if (hooks.read !== undefined) return hooks.read(remote, path, range)
      const bytes = files.get(keyOf(remote, path))
      if (bytes === undefined) throw new Error(`read target missing: ${path}`)
      return range === undefined
        ? new Uint8Array(bytes)
        : new Uint8Array(bytes.subarray(range.offset, range.offset + range.length))
    },
  }
  return { transport, calls, files }
}

function methodsOf(calls: readonly TransportCall[]): string[] {
  return calls.map((call) => call.method)
}

describe("sha256Hex", () => {
  test("#given empty bytes #when sha256Hex runs #then it returns the known empty-input digest", () => {
    expect(sha256Hex(new Uint8Array(0))).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855")
  })

  test("#given the FIPS abc vector #when sha256Hex runs #then it returns the known digest", () => {
    expect(sha256Hex(enc("abc"))).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
  })

  test("#given a Buffer #when sha256Hex runs #then it hashes like the same Uint8Array bytes", () => {
    const buffer = Buffer.from([0, 1, 2, 255])
    expect(sha256Hex(buffer)).toBe(sha256Hex(new Uint8Array([0, 1, 2, 255])))
    expect(sha256Hex(buffer)).toHaveLength(64)
  })

  test("#given non-Uint8Array input #when sha256Hex runs #then it throws a usage DoriSdkError", () => {
    const err = capture(() => sha256Hex("abc" as unknown as Uint8Array))
    expectUsageRefusal(err, "invalid_bytes")
  })
})

describe("parseFileRef valid refs", () => {
  test("#given a nested path #when parsed #then remote, path, and sha256 come back verbatim", () => {
    const parsed = parseFileRef(refString("buildbox", "home/user/project/file.txt"))
    expect(parsed).toEqual({ remote: "buildbox", path: "home/user/project/file.txt", sha256: HEX64 })
  })

  test("#given a bare filename path #when parsed #then the path has no directory prefix", () => {
    const parsed = parseFileRef(refString("lab-1", "notes.md"))
    expect(parsed).toEqual({ remote: "lab-1", path: "notes.md", sha256: HEX64 })
  })

  test("#given uppercase hex #when parsed #then the sha256 is normalized to lowercase", () => {
    const parsed = parseFileRef(refString("buildbox", "f.txt", HEX64_UPPER))
    expect(parsed.sha256).toBe(HEX64_UPPER.toLowerCase())
  })

  test("#given percent-encoded space and hash in a segment #when parsed #then the path is decoded", () => {
    const parsed = parseFileRef(refString("buildbox", "dir/a%20%23b.txt"))
    expect(parsed.path).toBe("dir/a #b.txt")
  })

  test("#given a dotted remote host name #when parsed #then the remote is kept whole", () => {
    const parsed = parseFileRef(refString("build-box.example.com", "d/f.bin"))
    expect(parsed.remote).toBe("build-box.example.com")
  })

  test("#given a dotfile segment and a non-leading tilde segment #when parsed #then both are kept", () => {
    const parsed = parseFileRef(refString("buildbox", ".hidden/~draft.txt"))
    expect(parsed.path).toBe(".hidden/~draft.txt")
  })
})

interface RefusalCase {
  name: string
  ref: string
  code: string
}

const REFUSALS: RefusalCase[] = [
  { name: "https scheme", ref: `https://file/buildbox/d/f.txt?sha256=${HEX64}`, code: "invalid_scheme" },
  { name: "uppercase scheme", ref: `DORITERM://file/buildbox/d/f.txt?sha256=${HEX64}`, code: "invalid_scheme" },
  { name: "missing doriterm scheme", ref: `file:///buildbox/d/f.txt?sha256=${HEX64}`, code: "invalid_scheme" },
  { name: "single-slash scheme", ref: `doriterm:/file/buildbox/d/f.txt?sha256=${HEX64}`, code: "invalid_scheme" },
  { name: "wrong host segment (files)", ref: `doriterm://files/buildbox/d/f.txt?sha256=${HEX64}`, code: "missing_file_prefix" },
  { name: "host segment with suffix (fileevil)", ref: `doriterm://fileevil/buildbox/d/f.txt?sha256=${HEX64}`, code: "missing_file_prefix" },
  { name: "missing query entirely", ref: `doriterm://file/buildbox/d/f.txt`, code: "missing_sha256" },
  { name: "empty query", ref: `doriterm://file/buildbox/d/f.txt?`, code: "missing_sha256" },
  { name: "empty sha256 value", ref: `doriterm://file/buildbox/d/f.txt?sha256=`, code: "missing_sha256" },
  { name: "sha256 param without equals", ref: `doriterm://file/buildbox/d/f.txt?sha256`, code: "missing_sha256" },
  { name: "short sha256 (63)", ref: refString("buildbox", "d/f.txt", "a".repeat(63)), code: "invalid_sha256_length" },
  { name: "long sha256 (65)", ref: refString("buildbox", "d/f.txt", "a".repeat(65)), code: "invalid_sha256_length" },
  { name: "non-hex sha256 (g)", ref: refString("buildbox", "d/f.txt", `g${"a".repeat(63)}`), code: "invalid_sha256_hex" },
  { name: "sha256 value with extra equals", ref: `doriterm://file/buildbox/d/f.txt?sha256=${HEX64}=`, code: "invalid_sha256_hex" },
  { name: "extra query param after sha256", ref: `doriterm://file/buildbox/d/f.txt?sha256=${HEX64}&x=1`, code: "unexpected_query_param" },
  { name: "duplicate sha256 param", ref: `doriterm://file/buildbox/d/f.txt?sha256=${HEX64}&sha256=${HEX64}`, code: "unexpected_query_param" },
  { name: "wrong query param name", ref: `doriterm://file/buildbox/d/f.txt?foo=${HEX64}`, code: "unexpected_query_param" },
  { name: "second question mark in query", ref: `doriterm://file/buildbox/d/f.txt?sha256=${HEX64}?x=1`, code: "unexpected_query_param" },
  { name: "fragment after query", ref: `doriterm://file/buildbox/d/f.txt?sha256=${HEX64}#frag`, code: "unexpected_fragment" },
  { name: "empty remote segment", ref: `doriterm://file//d/f.txt?sha256=${HEX64}`, code: "empty_remote" },
  { name: "empty remote and path", ref: `doriterm://file/?sha256=${HEX64}`, code: "empty_remote" },
  { name: "remote dotdot segment", ref: `doriterm://file/../d/f.txt?sha256=${HEX64}`, code: "invalid_remote" },
  { name: "remote with encoded slash", ref: `doriterm://file/buil%2Fdbox/d/f.txt?sha256=${HEX64}`, code: "invalid_remote" },
  { name: "remote only, no path segment", ref: `doriterm://file/buildbox?sha256=${HEX64}`, code: "missing_path" },
  { name: "remote with trailing slash, no path", ref: `doriterm://file/buildbox/?sha256=${HEX64}`, code: "missing_path" },
  { name: "tilde-leading path", ref: refString("buildbox", "~/secret.txt"), code: "tilde_path" },
  { name: "tilde-user path", ref: refString("buildbox", "~alice/secret.txt"), code: "tilde_path" },
  { name: "percent-encoded tilde path", ref: refString("buildbox", "%7Ealice/secret.txt"), code: "tilde_path" },
  { name: "leading dotdot traversal", ref: refString("buildbox", "../etc/passwd"), code: "path_traversal" },
  { name: "mid-path dotdot traversal", ref: refString("buildbox", "d/../../etc/passwd"), code: "path_traversal" },
  { name: "percent-encoded dotdot traversal", ref: refString("buildbox", "%2e%2e/etc/passwd"), code: "path_traversal" },
  { name: "dot segment in path", ref: refString("buildbox", "d/./f.txt"), code: "path_traversal" },
  { name: "absolute-ish double slash after remote", ref: `doriterm://file/buildbox//etc/passwd?sha256=${HEX64}`, code: "absolute_path" },
  { name: "double slash mid-path", ref: refString("buildbox", "d//f.txt"), code: "empty_segment" },
  { name: "trailing slash path", ref: refString("buildbox", "d/f.txt/"), code: "empty_segment" },
  { name: "backslash in path", ref: refString("buildbox", "d\\f.txt"), code: "invalid_path_encoding" },
  { name: "encoded slash inside a segment", ref: refString("buildbox", "d%2Ff.txt"), code: "invalid_path_encoding" },
  { name: "encoded backslash inside a segment", ref: refString("buildbox", "d%5Cf.txt"), code: "invalid_path_encoding" },
  { name: "malformed percent escape", ref: refString("buildbox", "d/%zz.txt"), code: "invalid_path_encoding" },
  { name: "lone percent sign in segment", ref: refString("buildbox", "d/100%file"), code: "invalid_path_encoding" },
  { name: "literal space in path", ref: refString("buildbox", "d/my file.txt"), code: "invalid_path_encoding" },
  { name: "leading whitespace on the whole ref", ref: ` ${refString("buildbox", "d/f.txt")}`, code: "invalid_path_encoding" },
]

describe("parseFileRef refusals", () => {
  for (const refusal of REFUSALS) {
    test(`#given ${refusal.name} #when parseFileRef runs #then it throws usage ${refusal.code} with a hint`, () => {
      const err = capture(() => parseFileRef(refusal.ref))
      expectUsageRefusal(err, refusal.code)
    })
  }

  test("#given an empty string #when parseFileRef runs #then it throws usage invalid_scheme", () => {
    expectUsageRefusal(capture(() => parseFileRef("")), "invalid_scheme")
  })
})

describe("atomicWriteRemoteFile", () => {
  test("#given bytes matching the ref sha256 #when written #then putPart then exactly one rename to the final path", async () => {
    // given
    const bytes = enc("hello remote\n")
    const ref = parseFileRef(refString("buildbox", "dir/file.txt", sha256Hex(bytes)))
    const fake = makeFakeTransport()
    // when
    const result = await atomicWriteRemoteFile(fake.transport, ref, bytes, { partSuffix: "fixed1" })
    // then
    expect(result).toEqual({
      ok: true,
      finalPath: "dir/file.txt",
      sha256: sha256Hex(bytes),
      expectedSha256: sha256Hex(bytes),
    })
    expect(result.partPath).toBeUndefined()
    expect(methodsOf(fake.calls)).toEqual(["putPart", "rename"])
    const put = fake.calls[0] as Extract<TransportCall, { method: "putPart" }>
    expect(put.remote).toBe("buildbox")
    expect(put.path).toBe("dir/file.txt")
    expect(put.tmpPath).toBe("dir/file.txt.part-fixed1")
    expect(dec(put.bytes)).toBe("hello remote\n")
    const rename = fake.calls[1] as Extract<TransportCall, { method: "rename" }>
    expect(rename).toEqual({ method: "rename", remote: "buildbox", tmpPath: "dir/file.txt.part-fixed1", path: "dir/file.txt" })
    expect(fake.files.get("buildbox\ndir/file.txt")).toEqual(bytes)
    expect(fake.files.has("buildbox\ndir/file.txt.part-fixed1")).toBe(false)
  })

  test("#given no partSuffix option #when written #then a random 16-hex .part suffix is used consistently", async () => {
    const bytes = enc("random suffix\n")
    const ref = parseFileRef(refString("buildbox", "dir/file.txt", sha256Hex(bytes)))
    const fake = makeFakeTransport()
    const result = await atomicWriteRemoteFile(fake.transport, ref, bytes)
    expect(result.ok).toBe(true)
    const put = fake.calls[0] as Extract<TransportCall, { method: "putPart" }>
    expect(put.tmpPath).toMatch(/^dir\/file\.txt\.part-[0-9a-f]{16}$/)
    const rename = fake.calls[1] as Extract<TransportCall, { method: "rename" }>
    expect(rename.tmpPath).toBe(put.tmpPath)
  })

  test("#given bytes whose sha256 differs from the ref #when written #then rename is refused and the .part path is reported", async () => {
    // given
    const goodHashSource = enc("good content\n")
    const ref = parseFileRef(refString("buildbox", "dir/file.txt", sha256Hex(goodHashSource)))
    const tampered = enc("tampered content\n")
    const fake = makeFakeTransport()
    // when
    const result = await atomicWriteRemoteFile(fake.transport, ref, tampered, { partSuffix: "fixed2" })
    // then
    expect(result.ok).toBe(false)
    expect(result.finalPath).toBe("dir/file.txt")
    expect(result.partPath).toBe("dir/file.txt.part-fixed2")
    expect(result.sha256).toBe(sha256Hex(tampered))
    expect(result.expectedSha256).toBe(sha256Hex(goodHashSource))
    expect(methodsOf(fake.calls)).toEqual(["putPart"])
    expect(fake.calls.some((call) => call.method === "rename")).toBe(false)
    expect(fake.files.get("buildbox\ndir/file.txt.part-fixed2")).toEqual(tampered)
    expect(fake.files.has("buildbox\ndir/file.txt")).toBe(false)
  })

  test("#given a hand-built tilde ref #when written #then it refuses usage before any transport call", async () => {
    const fake = makeFakeTransport()
    const badRef: ParsedFileRef = { remote: "buildbox", path: "~/secret.txt", sha256: HEX64 }
    const err = await captureAsync(() => atomicWriteRemoteFile(fake.transport, badRef, enc("x"), { partSuffix: "s1" }))
    expectUsageRefusal(err, "tilde_path")
    expect(fake.calls).toEqual([])
  })

  test("#given a hand-built traversal ref #when written #then it refuses usage before any transport call", async () => {
    const fake = makeFakeTransport()
    const badRef: ParsedFileRef = { remote: "buildbox", path: "d/../../escape.txt", sha256: HEX64 }
    const err = await captureAsync(() => atomicWriteRemoteFile(fake.transport, badRef, enc("x")))
    expectUsageRefusal(err, "path_traversal")
    expect(fake.calls).toEqual([])
  })

  test("#given a hand-built ref with a short sha256 #when written #then it refuses usage before any transport call", async () => {
    const fake = makeFakeTransport()
    const badRef: ParsedFileRef = { remote: "buildbox", path: "d/f.txt", sha256: "abc" }
    const err = await captureAsync(() => atomicWriteRemoteFile(fake.transport, badRef, enc("x")))
    expectUsageRefusal(err, "invalid_sha256_length")
    expect(fake.calls).toEqual([])
  })

  test("#given a partSuffix containing a slash #when written #then it refuses usage before any transport call", async () => {
    const bytes = enc("x")
    const ref = parseFileRef(refString("buildbox", "d/f.txt", sha256Hex(bytes)))
    const fake = makeFakeTransport()
    const err = await captureAsync(() => atomicWriteRemoteFile(fake.transport, ref, bytes, { partSuffix: "a/b" }))
    expectUsageRefusal(err, "invalid_part_suffix")
    expect(fake.calls).toEqual([])
  })

  test("#given a transport putPart failure #when written #then the error propagates and rename is never called", async () => {
    const bytes = enc("x")
    const ref = parseFileRef(refString("buildbox", "d/f.txt", sha256Hex(bytes)))
    const calls: string[] = []
    const failing: RemoteFileTransport = {
      async stat(): Promise<RemoteFileStat> {
        return { exists: false }
      },
      async putPart(): Promise<void> {
        calls.push("putPart")
        throw new Error("disk full")
      },
      async rename(): Promise<void> {
        calls.push("rename")
      },
      async read(): Promise<Uint8Array> {
        return new Uint8Array(0)
      },
    }
    const err = await captureAsync(() => atomicWriteRemoteFile(failing, ref, bytes))
    expect(err).toBeInstanceOf(Error)
    expect((err as Error).message).toBe("disk full")
    expect(calls).toEqual(["putPart"])
  })
})

describe("fetchAllVerified", () => {
  test("#given remote bytes matching the ref sha256 #when fetched #then the bytes come back from one un-ranged read", async () => {
    const content = enc("verified full content\n")
    const ref = parseFileRef(refString("buildbox", "dir/file.txt", sha256Hex(content)))
    const fake = makeFakeTransport({ "buildbox\ndir/file.txt": content })
    const bytes = await fetchAllVerified(fake.transport, ref)
    expect(bytes).toEqual(content)
    expect(methodsOf(fake.calls)).toEqual(["read"])
    const read = fake.calls[0] as Extract<TransportCall, { method: "read" }>
    expect(read.remote).toBe("buildbox")
    expect(read.path).toBe("dir/file.txt")
    expect(read.range).toBeUndefined()
  })

  test("#given remote bytes that differ from the ref sha256 #when fetched #then it throws wrong_state sha256_mismatch with details", async () => {
    const good = enc("good content\n")
    const corrupt = enc("corrupt content!\n")
    const ref = parseFileRef(refString("buildbox", "dir/file.txt", sha256Hex(good)))
    const fake = makeFakeTransport({ "buildbox\ndir/file.txt": corrupt })
    const err = await captureAsync(() => fetchAllVerified(fake.transport, ref))
    expect(err).toBeInstanceOf(DoriSdkError)
    const sdkErr = err as DoriSdkError
    expect(sdkErr.kind).toBe("wrong_state")
    expect(sdkErr.code).toBe("sha256_mismatch")
    expect(sdkErr.hint.trim()).not.toBe("")
    expect(sdkErr.details).toEqual({
      remote: "buildbox",
      path: "dir/file.txt",
      expectedSha256: sha256Hex(good),
      actualSha256: sha256Hex(corrupt),
    })
    expect(methodsOf(fake.calls)).toEqual(["read"])
  })

  test("#given a hand-built tilde ref #when fetched #then it refuses usage before any transport call", async () => {
    const fake = makeFakeTransport()
    const badRef: ParsedFileRef = { remote: "buildbox", path: "~/secret.txt", sha256: HEX64 }
    const err = await captureAsync(() => fetchAllVerified(fake.transport, badRef))
    expectUsageRefusal(err, "tilde_path")
    expect(fake.calls).toEqual([])
  })
})

describe("rangedFetch", () => {
  test("#given ranges in a caller-chosen order #when fetched #then reads run in that order and bytes concatenate in that order", async () => {
    const content = enc("0123456789ABCDEF")
    const ref = parseFileRef(refString("buildbox", "d/blob.bin", sha256Hex(content)))
    const fake = makeFakeTransport({ "buildbox\nd/blob.bin": content })
    const ranges: ByteRange[] = [
      { offset: 10, length: 3 },
      { offset: 0, length: 4 },
      { offset: 4, length: 2 },
    ]
    const bytes = await rangedFetch(fake.transport, ref, ranges)
    expect(dec(bytes)).toBe("ABC012345")
    expect(methodsOf(fake.calls)).toEqual(["read", "read", "read"])
    const readRanges = fake.calls.map((call) => (call as Extract<TransportCall, { method: "read" }>).range)
    expect(readRanges).toEqual(ranges)
  })

  test("#given overlapping duplicate ranges #when fetched #then each range contributes its bytes in order", async () => {
    const content = enc("abcd")
    const ref = parseFileRef(refString("buildbox", "d/f.txt", sha256Hex(content)))
    const fake = makeFakeTransport({ "buildbox\nd/f.txt": content })
    const bytes = await rangedFetch(fake.transport, ref, [
      { offset: 0, length: 2 },
      { offset: 0, length: 2 },
    ])
    expect(dec(bytes)).toBe("abab")
  })

  test("#given a full-coverage range but a ref sha256 that does not match #when fetched #then bytes return unverified (no sha claim)", async () => {
    const content = enc("unverified bytes")
    const wrongRef: ParsedFileRef = { remote: "buildbox", path: "d/f.txt", sha256: "0".repeat(64) }
    const fake = makeFakeTransport({ "buildbox\nd/f.txt": content })
    const bytes = await rangedFetch(fake.transport, wrongRef, [{ offset: 0, length: content.length }])
    expect(bytes).toEqual(content)
    expect(methodsOf(fake.calls)).toEqual(["read"])
  })

  test("#given an empty ranges array #when fetched #then it refuses usage before any transport call", async () => {
    const ref = parseFileRef(refString("buildbox", "d/f.txt"))
    const fake = makeFakeTransport({ "buildbox\nd/f.txt": enc("data") })
    const err = await captureAsync(() => rangedFetch(fake.transport, ref, []))
    expectUsageRefusal(err, "invalid_ranges")
    expect(fake.calls).toEqual([])
  })

  test("#given a negative offset #when fetched #then it refuses usage before any transport call", async () => {
    const ref = parseFileRef(refString("buildbox", "d/f.txt"))
    const fake = makeFakeTransport({ "buildbox\nd/f.txt": enc("data") })
    const err = await captureAsync(() => rangedFetch(fake.transport, ref, [{ offset: -1, length: 2 }]))
    expectUsageRefusal(err, "invalid_range")
    expect(fake.calls).toEqual([])
  })

  test("#given a zero length range #when fetched #then it refuses usage before any transport call", async () => {
    const ref = parseFileRef(refString("buildbox", "d/f.txt"))
    const fake = makeFakeTransport({ "buildbox\nd/f.txt": enc("data") })
    const err = await captureAsync(() => rangedFetch(fake.transport, ref, [{ offset: 0, length: 0 }]))
    expectUsageRefusal(err, "invalid_range")
    expect(fake.calls).toEqual([])
  })

  test("#given a fractional length in the second range #when fetched #then it refuses usage and the first range is never read", async () => {
    const ref = parseFileRef(refString("buildbox", "d/f.txt"))
    const fake = makeFakeTransport({ "buildbox\nd/f.txt": enc("data") })
    const err = await captureAsync(() =>
      rangedFetch(fake.transport, ref, [
        { offset: 0, length: 2 },
        { offset: 2, length: 1.5 },
      ]),
    )
    expectUsageRefusal(err, "invalid_range")
    expect(fake.calls).toEqual([])
  })

  test("#given a transport returning fewer bytes than requested #when fetched #then it throws wrong_state range_length_mismatch", async () => {
    const ref = parseFileRef(refString("buildbox", "d/f.txt"))
    const fake = makeFakeTransport({}, { read: () => enc("ab") })
    const err = await captureAsync(() => rangedFetch(fake.transport, ref, [{ offset: 0, length: 4 }]))
    expect(err).toBeInstanceOf(DoriSdkError)
    const sdkErr = err as DoriSdkError
    expect(sdkErr.kind).toBe("wrong_state")
    expect(sdkErr.code).toBe("range_length_mismatch")
    expect(sdkErr.hint.trim()).not.toBe("")
    expect(methodsOf(fake.calls)).toEqual(["read"])
  })

  test("#given a hand-built traversal ref #when fetched in ranges #then it refuses usage before any transport call", async () => {
    const fake = makeFakeTransport()
    const badRef: ParsedFileRef = { remote: "buildbox", path: "../escape.txt", sha256: HEX64 }
    const err = await captureAsync(() => rangedFetch(fake.transport, badRef, [{ offset: 0, length: 1 }]))
    expectUsageRefusal(err, "path_traversal")
    expect(fake.calls).toEqual([])
  })
})
