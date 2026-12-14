import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { z } from "zod"

// A reusable workflow sees only the secrets its caller passes. An `environment:` on the called job does not make that
// environment's secrets readable under workflow_call: v5.1.112's installer mirror ran in omo-releases-sl and still read
// an empty R2 key, because publish.yml passed nothing (#16794). Every secret a called workflow reads must therefore be
// declared under on.workflow_call.secrets and passed by name from every caller, never through `secrets: inherit` (#9919).

const WORKFLOWS_DIR = join(import.meta.dir, "..", ".github", "workflows")
const LOCAL_WORKFLOW = "./.github/workflows/"

const callerJob = z.object({ uses: z.string().optional(), secrets: z.unknown().optional() }).passthrough()
const callerWorkflow = z.object({ jobs: z.record(z.string(), callerJob) }).passthrough()
const calleeWorkflow = z
  .object({
    on: z
      .object({
        workflow_call: z
          .object({ secrets: z.record(z.string(), z.unknown()).nullish() })
          .passthrough()
          .nullish(),
      })
      .passthrough(),
  })
  .passthrough()
const passedSecrets = z.record(z.string(), z.string())

function readWorkflow(file: string): string {
  return readFileSync(join(WORKFLOWS_DIR, file), "utf8")
}

function secretsRead(text: string): string[] {
  const names = new Set([...text.matchAll(/\bsecrets\.([A-Za-z0-9_]+)/g)].map((match) => match[1] ?? ""))
  names.delete("GITHUB_TOKEN")
  names.delete("")
  return [...names].sort()
}

const calls = readdirSync(WORKFLOWS_DIR)
  .filter((file) => file.endsWith(".yml") || file.endsWith(".yaml"))
  .flatMap((file) =>
    Object.entries(callerWorkflow.parse(Bun.YAML.parse(readWorkflow(file))).jobs).flatMap(([job, definition]) =>
      definition.uses?.startsWith(LOCAL_WORKFLOW)
        ? [
            {
              caller: `${file}/${job}`,
              callee: definition.uses.slice(LOCAL_WORKFLOW.length),
              passed: definition.secrets,
            },
          ]
        : [],
    ),
  )

describe("reusable workflow secrets (#16794, #9919)", () => {
  test("#given the release workflows #when scanned #then publish.yml calls installer-mirror.yml", () => {
    expect(
      calls.some(({ caller, callee }) => caller.startsWith("publish.yml/") && callee === "installer-mirror.yml"),
    ).toBe(true)
  })

  for (const { caller, callee, passed } of calls) {
    describe(`${caller} -> ${callee}`, () => {
      const text = readWorkflow(callee)
      const read = secretsRead(text)

      test("#then it passes secrets by name, never through inherit", () => {
        expect(passed).not.toBe("inherit")
      })

      test("#then the callee declares every secret it reads under workflow_call", () => {
        const declared = Object.keys(calleeWorkflow.parse(Bun.YAML.parse(text)).on.workflow_call?.secrets ?? {}).sort()
        expect(read.filter((name) => !declared.includes(name))).toEqual([])
      })

      test("#then the caller passes every secret the callee reads", () => {
        const given = passed === undefined ? [] : Object.keys(passedSecrets.parse(passed))
        expect(read.filter((name) => !given.includes(name))).toEqual([])
      })
    })
  }
})
