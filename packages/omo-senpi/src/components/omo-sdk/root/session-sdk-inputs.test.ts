import { expect, test } from "bun:test"
import { scenarioSetup } from "../../../../../../script/sdk-parity/fakes/setup"
import type { TableScenario } from "../../../../../../script/sdk-parity/expectation"
import type { OmoSdkRoot } from "../contract"

const principals = [
  { kind: "script", uid: 501 },
  { kind: "session", session_id: "t-1" },
] as const
for (const principal of principals) {
  test(`${principal.kind} filters the list by workspace, device, project, exact name and archived state before applying limit`, async () => {
    const query = async (input: Parameters<OmoSdkRoot["threads"]["list"]>[0]) => {
      const fixture = scenarioSetup({
        id: "list/input-filters",
        row: "threads.list",
        target: "this_device",
        kind: "effect",
        principal,
        input: {},
        expect: [],
      } satisfies TableScenario)
      const root = fixture.root as OmoSdkRoot
      const actual = await root.threads.list(input)
      if (actual.kind !== "ok") throw new Error(`list: ${actual.error.code}`)
      expect(fixture.calls().some((r) => r.port === "host" && r.op === "list_sessions")).toBe(true)
      return actual.threads.map((row) => row.thread)
    }
    expect(await query({ all_scope: true, device: "here", name: "LANE T-3", archived: false, limit: 1 })).toEqual([
      "t-3",
    ])
    expect(await query({ project: "/absent-project", all_scope: true })).toEqual([])
    expect(await query({ workspace: "/absent-workspace", device: "here" })).toEqual([])
    expect(await query({ archived: true })).toEqual([])
  })
  test(`${principal.kind} refuses send and first-prompt attachments before lookup, creation or delivery`, async () => {
    for (const key of ["send", "create"] as const) {
      const fixture = scenarioSetup({
        id: "attachment/refused",
        row: `threads.${key}`,
        target: "this_device",
        kind: "effect",
        principal,
        input: {},
        expect: [],
      } satisfies TableScenario)
      const root = fixture.root as OmoSdkRoot
      const message = { message: "hi", attachments: [{ path: "never-open" }] }
      const res =
        key === "send"
          ? await root.threads.send({ thread: "t-3", ...message })
          : await root.threads.create({ name: "lane", prompt: message })
      expect(res).toMatchObject({ kind: "error", error: { code: "unsupported", details: { feature: "attachments" } } })
      expect(fixture.calls()).toEqual([])
    }
  })
}

for (const principal of principals)
  test(`${principal.kind} cannot select a launch spec on an existing host`, async () => {
    const f = scenarioSetup({
      id: "launch/existing",
      row: "threads.create",
      principal,
      input: {},
      expect: [],
      kind: "effect",
    })
    expect(await (f.root as OmoSdkRoot).threads.create({ name: "test", launch_spec: "unopened" })).toMatchObject({
      kind: "error",
      error: { code: "unsupported", details: { feature: "launch_spec" } },
    })
    expect(f.calls()).toEqual([])
  })
