import { expect, test } from "bun:test"
import type { OmoSdkPort } from "../../../skills/omo/scripts/sdk/ports.ts"
import type { OmoSdk } from "."

// The shipped bundle carries no declarations, so this compile-time check is what ties the omo skill's SDK port to the
// SDK: if a config call's options or answer move, the package typecheck fails here. It lives under the package's
// tsconfig because the skill's stricter tsconfig cannot compile the SDK source graph.
const asSkillPort = (sdk: OmoSdk): OmoSdkPort => sdk

test("#given the omo SDK's type #when used as the omo skill's SDK port #then it is assignable", () => {
  expect(typeof asSkillPort).toBe("function")
})
