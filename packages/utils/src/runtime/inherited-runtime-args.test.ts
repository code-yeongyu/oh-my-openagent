import { expect, test } from "bun:test"

import { inheritedRuntimeArgs } from "./inherited-runtime-args"

test("#given a process's runtime options #when it starts omo again #then only the launcher's own are passed on", () => {
  const own = ["--config=/omo/own.toml", "--no-env-file", "--tsconfig-override=/omo/own.json"]
  expect(inheritedRuntimeArgs(["--inspect", ...own, "--smol"])).toEqual(own)
  const windows = ["--config=C:\\omo\\own.toml", "--tsconfig-override=C:/omo/own.json"]
  expect(inheritedRuntimeArgs(windows)).toEqual(windows)
  expect(inheritedRuntimeArgs(["--config=own.toml", "--tsconfig-override=./own.json", "--no-env-file=x"])).toEqual([])
  expect(inheritedRuntimeArgs([])).toEqual([])
})
