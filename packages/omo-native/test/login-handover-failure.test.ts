import { afterAll, beforeAll, expect, test } from "bun:test"
import {
  type CaseRun,
  cleanUp,
  type GoldenCase,
  prepareLauncher,
  REFUSED_ADOPT,
  runAll,
} from "./account-goldens.test-support"

// omo#14471, on the real entries (the npm launcher with the service-auth bundle built from this source, and the OpenCode
// edition's CLI) in a scratch HOME: the device service answers the sign-in's preflight, then refuses the key handover.
// `omo login` fails with the cause and the command that clears it, and never says it signed in. The fake service
// listens on a Unix socket under HOME, so the case runs on POSIX only.

const cases: GoldenCase[] = (["native", "opencode"] as const).map((edition) => ({
  id: `${edition}/login/device-service-not-reached`,
  edition,
  accounts: "closed",
  store: "empty",
  service: "approve",
  deviceService: "refuses-adopt",
  steps: [{ args: ["login"] }],
}))

let observed: ReadonlyMap<string, CaseRun> = new Map()

beforeAll(async () => {
  if (process.platform === "win32") return
  await prepareLauncher()
  observed = await runAll(cases)
}, 300_000)

afterAll(cleanUp)

test.skipIf(process.platform === "win32").each(cases.map((golden) => [golden.id] as const))(
  "#given a device service that refuses the key handover #when %s signs in #then it exits non-zero with the cause and the fix, and no success line",
  (id) => {
    const run = observed.get(id)
    expect(run?.refused).toEqual([])
    const [step] = run?.steps ?? []
    expect(step?.code).toBe(1)
    expect(step?.stderr).toContain(REFUSED_ADOPT)
    expect(step?.stderr).toContain("Run `omo remote enable`")
    expect(step?.stdout).not.toMatch(/Signed in to OmO/)
  },
)
