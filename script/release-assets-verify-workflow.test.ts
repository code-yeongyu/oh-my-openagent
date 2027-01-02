/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  DESKTOP_ENGINE_RELEASE_HOSTS,
  desktopEngineReleaseAssetName,
} from "../packages/senpi-desktop-engine/src/release-assets"
import { PLATFORMS } from "./build-binaries"
import { KEYCHAIN_HELPER_RELEASE_ASSET } from "./release-keychain-helper-target"
import { runBlock } from "./release-workflow-test-steps"
import { POSIX_WORKFLOW_ONLY } from "./fixtures/workflow-shell"

const CAPABILITIES = "omo-runtime-capabilities.json"
const CAPABILITIES_BYTES = '{"keychainHandoff":1}\n'
const SPAWN_TIMEOUT_MS = 20_000
const TEST_TIMEOUT_MS = 30_000
const REAL_CAPABILITIES_MODULE = new URL(
  "../packages/account-core/src/keychain-helper/runtime-capabilities.ts",
  import.meta.url,
)

const publishWorkflow = readFileSync(new URL("../.github/workflows/publish.yml", import.meta.url), "utf8").replace(
  /\r\n/g,
  "\n",
)
const verifyStep = runBlock(
  publishWorkflow,
  "      - name: Verify uploaded assets\n",
  "      - name: Delete draft release\n",
)
const uploadStep = runBlock(
  publishWorkflow,
  "      - name: Upload release assets\n",
  "      - name: Verify uploaded assets\n",
)
const restoreStep = uploadStep.slice(0, uploadStep.indexOf("ls -la .omo/release-binaries/"))

const LAUNCHERS = [
  ...PLATFORMS.map(({ platform }) => `omo-${platform}${platform.startsWith("windows-") ? ".exe" : ""}`),
  KEYCHAIN_HELPER_RELEASE_ASSET,
]
const ENGINES = DESKTOP_ENGINE_RELEASE_HOSTS.map((host) => desktopEngineReleaseAssetName(host) ?? "")

type Files = Record<string, string>

function checksums(files: Files, names: readonly string[]): string {
  return `${names
    .map(
      (name) =>
        `${createHash("sha256")
          .update(files[name] ?? "")
          .digest("hex")}  ${name}`,
    )
    .join("\n")}\n`
}

function release(extra: Files = {}): Files {
  const files: Files = {}
  for (const name of [...LAUNCHERS, ...ENGINES]) files[name] = `bytes of ${name}\n`
  Object.assign(files, extra)
  files.SHA256SUMS = checksums(
    files,
    Object.keys(files)
      .filter((name) => name.startsWith("omo-"))
      .sort(),
  )
  files["senpi-desktop-engine-checksums.txt"] = checksums(files, ENGINES)
  return files
}

function fakeGh(bin: string): void {
  mkdirSync(bin, { recursive: true })
  writeFileSync(
    join(bin, "gh"),
    [
      "#!/bin/bash",
      // The asks the restore may make: the list of the uploaded files, then one file by name.
      'if [ "$1 $2" = "release view" ]; then [ -z "${UNREADABLE:-}" ] && ls "$RELEASE_DIR"; exit; fi',
      '[ "$1" = release ] && [ "$2" = download ] || exit 1',
      'shift 3; dir=""; pattern=""',
      'while [ "$#" -gt 0 ]; do case "$1" in --pattern) pattern="$2"; shift 2 ;; --dir) dir="$2"; shift 2 ;; *) exit 2 ;; esac; done',
      'if [ -z "$pattern" ]; then cp "$RELEASE_DIR"/* "$dir/"; exit 0; fi',
      '[ -f "$RELEASE_DIR/$pattern" ] || exit 1',
      'cp "$RELEASE_DIR/$pattern" "$dir/"',
      "",
    ].join("\n"),
  )
  chmodSync(join(bin, "gh"), 0o755)
  if (spawnSync("bash", ["-c", "command -v shasum"], { timeout: SPAWN_TIMEOUT_MS }).status !== 0) {
    writeFileSync(
      join(bin, "shasum"),
      '#!/bin/bash\n[ "$1" = -a ] && [ "$2" = 256 ] || exit 2\nshift 2\nexec sha256sum "$@"\n',
    )
    chmodSync(join(bin, "shasum"), 0o755)
  }
}

type Run = {
  readonly status: number | null
  readonly stdout: string
  readonly stderr: string
  readonly built: readonly string[]
}

/** Runs a real step with `released` as the GitHub release and `built` as this run's .omo/release-binaries (null: skip_platform). */
function runStep(step: string, released: Files, built: Files | null, payloadDirs: readonly string[] = []): Run {
  const root = mkdtempSync(join(tmpdir(), "omo-release-assets-"))
  try {
    const releaseDir = join(root, "release")
    mkdirSync(releaseDir)
    for (const [name, bytes] of Object.entries(released)) writeFileSync(join(releaseDir, name), bytes)
    const checkout = join(root, "checkout")
    mkdirSync(checkout)
    if (built !== null) {
      mkdirSync(join(checkout, ".omo", "release-binaries"), { recursive: true })
      for (const [name, bytes] of Object.entries(built))
        writeFileSync(join(checkout, ".omo", "release-binaries", name), bytes)
      for (const dir of payloadDirs) {
        mkdirSync(join(checkout, ".omo", "release-binaries", dir))
        writeFileSync(join(checkout, ".omo", "release-binaries", dir, "omo-engine-trust-helper"), "payload\n")
      }
    }
    const stepTemp = join(root, "tmp")
    mkdirSync(stepTemp)
    fakeGh(join(root, "bin"))
    const result = spawnSync("bash", ["-e", "-c", `umask 077\n${step}`], {
      cwd: checkout,
      env: {
        ...process.env,
        PATH: `${join(root, "bin")}:${process.env.PATH ?? ""}`,
        RELEASE_DIR: releaseDir,
        VERSION: "5.0.0",
        TMPDIR: stepTemp,
      },
      encoding: "utf8",
      timeout: SPAWN_TIMEOUT_MS,
    })
    const builtDir = join(checkout, ".omo", "release-binaries")
    expect(readdirSync(stepTemp)).toEqual([])
    return {
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      built: existsSync(builtDir) ? readdirSync(builtDir).sort() : [],
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

const withCapabilities = (bytes: string = CAPABILITIES_BYTES): Files => release({ [CAPABILITIES]: bytes })

describe.skipIf(POSIX_WORKFLOW_ONLY)(
  "Verify uploaded assets compares the release with what the run built (RULING-77)",
  () => {
    test(
      "a complete release, capability file included, passes",
      () => {
        const files = withCapabilities()
        const run = runStep(verifyStep, files, files)
        expect(run.status, run.stderr).toBe(0)
        expect(run.stdout).toContain(`Verified ${Object.keys(files).length} release assets`)
      },
      TEST_TIMEOUT_MS,
    )

    test(
      "a build output missing the capability file fails Verify, even when the release matches it (unconditional)",
      () => {
        const run = runStep(verifyStep, release(), release())
        expect(run.status).not.toBe(0)
        expect(run.stdout + run.stderr).toContain(CAPABILITIES)
      },
      TEST_TIMEOUT_MS,
    )

    test(
      "payload directories the desktop-engine artifact carries are not release assets (#12018)",
      () => {
        const files = withCapabilities()
        const helpers = ["darwin-arm64", "darwin-x64", "win32-arm64", "win32-x64"].map(
          (host) => `engine-trust-helper-${host}`,
        )
        const run = runStep(verifyStep, files, files, helpers)
        expect(run.status, run.stderr).toBe(0)
        expect(runStep(verifyStep, files, withCapabilities('{"keychainHandoff":1}\n'), helpers).status).toBe(0)
        expect(runStep(verifyStep, release(), files, helpers).status).not.toBe(0)
      },
      TEST_TIMEOUT_MS,
    )

    const divergent: ReadonlyArray<readonly [string, Files, Files]> = [
      ["a built file that was not uploaded", release(), withCapabilities()],
      ["an uploaded file the run did not build", withCapabilities(), release()],
      [
        "a file SHA256SUMS does not list",
        { ...release(), [CAPABILITIES]: CAPABILITIES_BYTES },
        { ...release(), [CAPABILITIES]: CAPABILITIES_BYTES },
      ],
      ["a wrong digest", { ...withCapabilities(), [CAPABILITIES]: '{"keychainHandoff":9}\n' }, withCapabilities()],
      [
        "wrong capability bytes",
        withCapabilities('{"keychainHandoff":2}\n'),
        withCapabilities('{"keychainHandoff":2}\n'),
      ],
    ]
    for (const [label, released, built] of divergent) {
      test(
        `refuses ${label}`,
        () => {
          expect(runStep(verifyStep, released, built).status).not.toBe(0)
        },
        TEST_TIMEOUT_MS,
      )
    }

    test(
      "a skip_platform rerun (nothing built) is held to the floor and the checksum coverage",
      () => {
        expect(runStep(verifyStep, withCapabilities(), null).status).toBe(0)
        expect(runStep(verifyStep, release(), null).status).not.toBe(0)
        const noEngine = withCapabilities()
        delete noEngine[ENGINES[0] ?? ""]
        expect(runStep(verifyStep, noEngine, null).status).not.toBe(0)
        expect(runStep(verifyStep, { ...release(), [CAPABILITIES]: CAPABILITIES_BYTES }, null).status).not.toBe(0)
      },
      TEST_TIMEOUT_MS,
    )

    test.skipIf(!existsSync(REAL_CAPABILITIES_MODULE))(
      "the file build-omo-binary really writes is required once built",
      async () => {
        const real: unknown = await import(REAL_CAPABILITIES_MODULE.href)
        const name = Reflect.get(Object(real), "RUNTIME_CAPABILITIES_FILE")
        const text = Reflect.get(Object(real), "runtimeCapabilitiesText")
        if (typeof name !== "string" || typeof text !== "function")
          throw new Error("runtime-capabilities exports changed")
        const bytes = String(text())
        const built = release({ [name]: bytes })
        expect(runStep(verifyStep, built, built).status).toBe(0)
        expect(runStep(verifyStep, release(), built).status).not.toBe(0)
      },
      TEST_TIMEOUT_MS,
    )
  },
)

describe.skipIf(POSIX_WORKFLOW_ONLY)(
  "a rerun without a new darwin build keeps the capability file only through the restore (RULING-77)",
  () => {
    // The real restore step and the real verify step run back to back. SHA256SUMS stays in the built set because the upload
    // step between them regenerates it over omo-* and it then equals the published one. Each runs in its own subshell, as each
    // CI step runs in its own shell: one shell would let the verify step's EXIT trap replace the restore step's.
    const restoreThenVerify = `(\n${restoreStep}\n)\n(\n${verifyStep}\n)`

    test(
      "#given the earlier run published it #when this run built no darwin runtime #then it is restored from SHA256SUMS and Verify passes",
      () => {
        const published = withCapabilities()
        const built: Files = { ...published }
        delete built[CAPABILITIES]
        delete built["omo-darwin-arm64"]
        const run = runStep(restoreThenVerify, published, built)
        expect(run.status, run.stderr).toBe(0)
        expect(run.built).toContain(CAPABILITIES)
      },
      TEST_TIMEOUT_MS,
    )

    test(
      "#given it is neither built nor on the earlier release #when the rerun verifies #then Verify fails on the missing capability file",
      () => {
        const published = release()
        const built: Files = { ...published }
        delete built["omo-darwin-arm64"]
        const run = runStep(restoreThenVerify, published, built)
        expect(run.status).not.toBe(0)
        expect(run.stdout + run.stderr).toContain(CAPABILITIES)
        expect(run.built).not.toContain(CAPABILITIES)
      },
      TEST_TIMEOUT_MS,
    )
  },
)

describe.skipIf(POSIX_WORKFLOW_ONLY)("partial-rerun restore uses what the earlier run published", () => {
  test(
    "restores every SHA256SUMS entry this run did not build, the capability file included",
    () => {
      const published = withCapabilities()
      const built: Files = { ...published }
      delete built[CAPABILITIES]
      delete built["omo-linux-x64"]
      delete built.SHA256SUMS
      const run = runStep(restoreStep, published, built)
      expect(run.status, run.stderr).toBe(0)
      expect(run.built).toContain(CAPABILITIES)
      expect(run.built).toContain("omo-linux-x64")
    },
    TEST_TIMEOUT_MS,
  )

  test("refuses a restored launcher whose digest differs from the original checksum set", () => {
    const published = withCapabilities()
    const built: Files = { ...published }
    delete built["omo-linux-x64"]
    delete built.SHA256SUMS
    published["omo-linux-x64"] = "different"
    const run = runStep(restoreStep, published, built)
    expect(run.status, run.stderr).not.toBe(0)
    expect(run.stdout).toContain("FAILED")
  })

  test(
    "a file this run did not build is not taken over without a published checksum",
    () => {
      const published = withCapabilities()
      const built: Files = { ...published }
      delete published.SHA256SUMS
      expect(runStep(restoreStep, published, built).status).toBe(0)
      expect(runStep(restoreStep, {}, built).status).toBe(0)
      for (const missing of ["omo-linux-x64", "omo-keychain-darwin-universal", CAPABILITIES]) {
        const { [missing]: _, ...partial } = built
        const run = runStep(restoreStep, published, partial)
        expect(run.status).not.toBe(0)
        expect(run.stdout).toContain(missing)
        expect(run.built).not.toContain(missing)
      }
    },
    TEST_TIMEOUT_MS,
  )

  test("a release that cannot be read stops the run, even when this run built everything", () => {
    process.env.UNREADABLE = "1"
    try {
      expect(runStep(restoreStep, withCapabilities(), withCapabilities()).status).not.toBe(0)
    } finally {
      delete process.env.UNREADABLE
    }
  })
})

test("no step infers the release contents from source text", () => {
  expect(publishWorkflow).not.toContain("script/build-omo-binary.ts;")
  expect(publishWorkflow).not.toMatch(/grep -qF[^\n]*build-omo-binary/)
})
