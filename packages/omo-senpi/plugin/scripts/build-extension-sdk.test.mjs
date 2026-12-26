import { expect, test } from "bun:test"

import { chunkNamesImported, isSplitWrapperInput, pruneChunkExports } from "./build-extension-sdk.mjs"

// The bundler's metafile names the split build's temporary entry wrappers in whatever form the platform hands back.
// Each form below is one a CI run of #16355 produced; a resolved-path prefix check missed the first two, so a deleted
// wrapper reached the source stamp and the build failed with ENOENT on macOS and Windows (#16421).
const work = "/var/folders/q2/abc/T/omo-sdk-runtime-split-0lfcR7"

test("a wrapper named through macOS's /private/var realpath is the build's own", () => {
  expect(
    isSplitWrapperInput("/private/var/folders/q2/abc/T/omo-sdk-runtime-split-0lfcR7/entries/account.ts", work),
  ).toBe(true)
})

test("a wrapper named on another Windows drive, backslashes and short user name, is the build's own", () => {
  expect(
    isSplitWrapperInput(
      "C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\omo-sdk-runtime-split-0lfcR7\\entries\\account.ts",
      "C:\\Users\\runneradmin\\AppData\\Local\\Temp\\omo-sdk-runtime-split-0lfcR7",
    ),
  ).toBe(true)
})

test("a wrapper named relative to the repo is the build's own", () => {
  expect(isSplitWrapperInput("../../../tmp/omo-sdk-runtime-split-0lfcR7/entries/threads.ts", work)).toBe(true)
})

test("a wrapper named from the work dir itself (TMPDIR is the checkout root) is the build's own", () => {
  expect(isSplitWrapperInput("omo-sdk-runtime-split-0lfcR7/entries/sdk.ts", work)).toBe(true)
})

test("a repo source is not a wrapper, nor is another build's work directory", () => {
  expect(isSplitWrapperInput("packages/omo-senpi/src/extension/omo-sdk.ts", work)).toBe(false)
  expect(isSplitWrapperInput("/tmp/omo-sdk-runtime-split-OTHER1/entries/account.ts", work)).toBe(false)
  expect(isSplitWrapperInput("packages/x/entries/account.ts", work)).toBe(false)
})

test("minified consumers retain renamed exports but not imports removed by the minifier", () => {
  const name = "chunk-abc.js"
  const built = new Map([["sdk.js", 'import{kept as k}from"./chunk-abc.js";']])
  const chunk = "export{a as kept,b as dropped};"
  expect(pruneChunkExports(chunk, chunkNamesImported(built).get(name))).toBe("export{a as kept};")
  built.set("lazy.js", 'import("./chunk-abc.js")')
  expect(pruneChunkExports(chunk, chunkNamesImported(built).get(name))).toBe(chunk)
})
