import { describe, expect, test } from "bun:test"
import { z } from "zod"
import { calls, readWorkflow, workflowFiles } from "./reusable-workflow.test-support"

// A reusable workflow sees only the secrets its caller passes. An `environment:` on the called job does not make that
// environment's secrets readable under workflow_call: v5.1.112's installer mirror ran in omo-releases-sl and still read
// an empty R2 key, because publish.yml passed nothing (#16794). Every secret a called workflow reads must therefore be
// declared under on.workflow_call.secrets and passed by name from every caller, never through `secrets: inherit` (#9919).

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

function secretsRead(text: string): string[] {
  const names = new Set([...text.matchAll(/\bsecrets\.([A-Za-z0-9_]+)/g)].map((match) => match[1] ?? ""))
  names.delete("GITHUB_TOKEN")
  names.delete("")
  return [...names].sort()
}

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

      test("#then the caller passes no secret the callee does not read", () => {
        const given = passed === undefined || passed === "inherit" ? [] : Object.keys(passedSecrets.parse(passed))
        expect(given.filter((name) => !read.includes(name))).toEqual([])
      })
    })
  }
})

// The release-notes deny list names private repositories and people (#13162). Only the step that renders or checks the
// notes may see it: never the workflow or a job env, never a second step, and never an installing or building job.
const DENY_LIST = "RELEASE_NOTES_PRIVATE_NAMES"
const DENY_LIST_READERS: Readonly<Record<string, readonly string[]>> = {
  "ci-platform.yml": ["platform#secrets"],
  "ci.yml": ["draft-release/Generate release notes#env"],
  "publish.yml": [
    "release-notes/Render the release notes#env",
    "verify-release-notes/Verify the release notes exist on the prepared source#env",
  ],
}

const step = z.object({ name: z.string().optional(), env: z.unknown().optional() }).passthrough()
const workflowJobs = z
  .object({ jobs: z.record(z.string(), z.object({ steps: z.array(step).optional() }).passthrough()) })
  .passthrough()

function mentions(value: unknown, secret: string): boolean {
  return new RegExp(`\\bsecrets\\s*\\.\\s*${secret}\\b`).test(JSON.stringify(value ?? null))
}

/**
 * Every place in a workflow that reads `secret`: `workflow`, `<job>`, `<job>#secrets` (a reusable call's by-name pass,
 * held to the callee's reads above), `<job>/<step>#env` or `<job>/<step>#other`.
 */
function placesReading(text: string, secret: string): string[] {
  const { jobs, ...top } = workflowJobs.parse(Bun.YAML.parse(text))
  const places = mentions(top, secret) ? ["workflow"] : []
  for (const [name, job] of Object.entries(jobs)) {
    const { steps, secrets, ...rest } = job
    if (mentions(rest, secret)) places.push(name)
    if (mentions(secrets, secret)) places.push(`${name}#secrets`)
    for (const [index, { env, ...other }] of (steps ?? []).entries()) {
      const label = `${name}/${other.name ?? `step ${index}`}`
      if (mentions(env, secret)) places.push(`${label}#env`)
      if (mentions(other, secret)) places.push(`${label}#other`)
    }
  }
  return places.sort()
}

describe("release-notes deny list scope (#13162)", () => {
  for (const file of workflowFiles) {
    test(`#given ${file} #when scanned #then only its release-notes step env reads the deny list`, () => {
      expect({ file, places: placesReading(readWorkflow(file), DENY_LIST) }).toEqual({
        file,
        places: [...(DENY_LIST_READERS[file] ?? [])].sort(),
      })
    })
  }

  test("#given the deny list at workflow, job and second-step level #when scanned #then each place is reported", () => {
    const ref = "${{ secrets.RELEASE_NOTES_PRIVATE_NAMES }}"
    const text = JSON.stringify({
      env: { A: ref },
      jobs: {
        build: {
          env: { B: ref },
          steps: [
            { name: "Notes", env: { C: ref } },
            { name: "Other", run: `echo ${ref}` },
          ],
        },
        call: { uses: "./.github/workflows/x.yml", secrets: { D: ref } },
      },
    })
    expect(placesReading(text, DENY_LIST)).toEqual([
      "build",
      "build/Notes#env",
      "build/Other#other",
      "call#secrets",
      "workflow",
    ])
  })
})
