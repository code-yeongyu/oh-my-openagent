import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"

// #16569: each release key is read by one minimal job that installs and builds nothing, and the job that builds what
// that key ships holds no key. publish.yml reads its secrets directly, which resolves only while publish.yml is not a
// reusable workflow: a called workflow sees just the secrets its caller passes by name (#16794, #16795), so a
// workflow_call trigger here would silently empty every key below. reusable-workflow-secrets.test.ts covers the callers.

type Job = { readonly steps?: readonly Record<string, unknown>[] } & Record<string, unknown>
const workflow = Bun.YAML.parse(readFileSync(new URL("../.github/workflows/publish.yml", import.meta.url), "utf8")) as {
  on: Record<string, unknown>
  jobs: Record<string, Job>
}

function secretsOf(job: Job): string[] {
  const names = new Set(
    [...JSON.stringify(job).matchAll(/secrets\s*\.\s*([A-Za-z0-9_]+)/g)].map((match) => match[1] ?? ""),
  )
  names.delete("GITHUB_TOKEN")
  names.delete("")
  return [...names].sort()
}

/**
 * Key -> the jobs allowed to read it. Every other job in publish.yml must not. preflight-trust only checks that the
 * marketplace token is set; promote moves dist-tags of an already-published beta. Neither installs or builds.
 */
const KEY_READERS: Readonly<Record<string, readonly string[]>> = {
  LAZYCODEX_SYNC_TOKEN: ["preflight-trust", "release"],
  NODE_AUTH_TOKEN: ["move-omo-ai-beta", "promote"],
}

/** Halves split from a key job that install or build what the key ships; they must read no key at all. */
const KEYLESS_HALVES = ["generate-release-state", "release-build", "post-publish-verify"] as const

describe("publish.yml release keys (#16569)", () => {
  test("#given publish.yml #when its triggers are read #then it is no reusable workflow, so its secrets reads resolve", () => {
    expect(Object.keys(workflow.on)).not.toContain("workflow_call")
  })

  test("#given each moved key #when every job's secrets are read #then only its minimal job reads it", () => {
    for (const [key, allowed] of Object.entries(KEY_READERS)) {
      const readers = Object.entries(workflow.jobs)
        .filter(([, job]) => secretsOf(job).includes(key))
        .map(([name]) => name)
        .sort()
      expect({ key, readers }).toEqual({ key, readers: [...allowed].sort() })
    }
  })

  test("#given the keyless halves #when their secrets are read #then they read none but GITHUB_TOKEN", () => {
    for (const name of KEYLESS_HALVES) {
      const job = workflow.jobs[name]
      if (job === undefined) throw new Error(`publish.yml has no ${name} job`)
      expect({ name, secrets: secretsOf(job) }).toEqual({ name, secrets: [] })
    }
  })

  test("#given promote moves dist-tags #when its permissions are read #then it can request a trusted-publishing token", () => {
    expect(workflow.jobs.promote?.permissions).toEqual({ contents: "read", "id-token": "write" })
  })

  test("#given a keyless half that reads a key #when checked #then the check reports it", () => {
    expect(secretsOf({ steps: [{ env: { TOKEN: "${{ secrets.NODE_AUTH_TOKEN }}" } }] })).toEqual(["NODE_AUTH_TOKEN"])
  })
})
