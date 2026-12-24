import { appendFileSync, readFileSync, writeFileSync } from "node:fs"
import type { FakeGhScenario } from "./release-state-inventory-fake-gh.ts"

type State = { calls: number; snapshotPass: number }

function parseVars(args: readonly string[]): Record<string, string> {
  const vars: Record<string, string> = {}
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "-F" || args[i] === "-f") {
      const pair = args[i + 1] ?? ""
      const eq = pair.indexOf("=")
      if (eq > 0) vars[pair.slice(0, eq)] = pair.slice(eq + 1)
      i++
    }
  }
  return vars
}

function makePr(overrides: Record<string, unknown>) {
  return {
    state: "OPEN",
    baseRefName: "dev",
    headRepository: { nameWithOwner: "owner/repo" },
    title: "release: pr",
    body: "",
    mergeable: "MERGEABLE",
    mergeStateStatus: "BLOCKED",
    autoMergeRequest: null,
    ...overrides,
  }
}

function handleNarrowing(query: string, vars: Record<string, string>, emit: (obj: unknown) => never): void {
  if (/pullRequests\(states:\s*OPEN/.test(query)) {
    process.stderr.write("FORBIDDEN repo-wide open PR query\n")
    process.exit(99)
  }
  if (query.includes("statusCheckRollup")) {
    const number = Number(vars["number"])
    const run = (name: string, conclusion: string, isRequired: boolean) => ({
      __typename: "CheckRun",
      name,
      status: "COMPLETED",
      conclusion,
      startedAt: "2026-12-22T00:00:00Z",
      checkSuite: { status: "COMPLETED" },
      isRequired,
    })
    const contexts = vars["cursor"]
      ? { nodes: [run("typecheck", "FAILURE", true)], pageInfo: { hasNextPage: false, endCursor: null } }
      : { nodes: [run("optional", "FAILURE", false)], pageInfo: { hasNextPage: true, endCursor: "checks-p2" } }
    const commit =
      number === 7002
        ? { oid: "2".repeat(40), statusCheckRollup: { contexts } }
        : { oid: "3".repeat(40), statusCheckRollup: null }
    emit({ data: { repository: { pullRequest: { number, commits: { nodes: [{ commit }] } } } } })
  }
  if (query.includes("releaseRefs:") && !vars["cursor"]) {
    const page1Refs = Array.from({ length: 100 }, (_, i) => ({
      name: i === 0 ? "v5.1.160-source-state" : `other-branch-${i}`,
      target: { oid: String(i + 1).padStart(40, "a") },
    }))
    emit({
      data: {
        repository: {
          devRef: { target: { oid: "d".repeat(40) } },
          masterRef: { target: { oid: "m".repeat(40) } },
          releaseRefs: { nodes: page1Refs, pageInfo: { hasNextPage: true, endCursor: "ref-p2" } },
          releases: {
            nodes: [{ tagName: "v5.1.162", isDraft: false, publishedAt: "2026-12-22T00:00:00Z" }],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
        search: {
          nodes: [
            makePr({
              number: 7004,
              headRefName: "release/v5.1.163-source-state",
              headRefOid: "3".repeat(40),
              title: "release: v5.1.163",
              body: "Automated release-state PR for v5.1.163.",
              mergeable: "UNKNOWN",
              mergeStateStatus: "UNKNOWN",
            }),
            makePr({
              number: 7005,
              headRefName: "release/v5.1.163-source-state",
              headRefOid: "9".repeat(40),
              headRepository: { nameWithOwner: "attacker/repo" },
            }),
          ],
          pageInfo: { hasNextPage: false, endCursor: null },
        },
      },
    })
  }
  if (query.includes("releaseRefs:") && vars["cursor"] === "ref-p2") {
    emit({
      data: {
        repository: {
          releaseRefs: {
            nodes: [
              { name: "other-branch-100", target: { oid: "b".repeat(40) } },
              { name: "v5.1.162-source-state", target: { oid: "2".repeat(40) } },
              { name: "other-branch-102", target: { oid: "c".repeat(40) } },
            ],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      },
    })
  }
  if (query.includes("associatedPullRequests(")) {
    const repo: Record<string, unknown> = {
      devRef: { target: { oid: "d".repeat(40) } },
      masterRef: { target: { oid: "m".repeat(40) } },
    }
    for (const m of query.matchAll(/(\w+):\s*ref\(qualifiedName:\s*"refs\/heads\/release\/([^"]+)"\)/g)) {
      const alias = m[1] ?? ""
      const refName = m[2] ?? ""
      if (refName === "v5.1.160-source-state") {
        repo[alias] = {
          name: refName,
          target: { oid: "1".padStart(40, "a") },
          associatedPullRequests: {
            nodes: [
              makePr({
                number: 7001,
                baseRefName: "master",
                headRefName: "release/v5.1.160-source-state",
                headRefOid: "1".padStart(40, "a"),
              }),
            ],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        }
      } else if (refName === "v5.1.162-source-state") {
        repo[alias] = {
          name: refName,
          target: { oid: "2".repeat(40) },
          associatedPullRequests: {
            nodes: [
              makePr({
                number: 7002,
                headRefName: "release/v5.1.162-source-state",
                headRefOid: "2".repeat(40),
                title: "release: v5.1.162",
                body: "Automated release-state PR for v5.1.162.",
                autoMergeRequest: { enabledAt: "2026-12-22T01:00:00Z" },
              }),
              makePr({
                number: 7003,
                headRefName: "release/v5.1.162-source-state",
                headRefOid: "f".repeat(40),
                headRepository: { nameWithOwner: "fork-user/repo" },
              }),
            ],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        }
      }
    }
    emit({ data: { repository: repo } })
  }
}

function handleMidReadSkew(query: string, state: State, emit: (obj: unknown) => never): void {
  if (query.includes("releaseRefs:")) {
    state.snapshotPass += 1
    const devOid = state.snapshotPass === 1 ? "1".repeat(40) : "2".repeat(40)
    emit({
      data: {
        repository: {
          devRef: { target: { oid: devOid } },
          masterRef: { target: { oid: "m".repeat(40) } },
          releaseRefs: {
            nodes: [{ name: "v5.1.162-source-state", target: { oid: "a".repeat(40) } }],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
          releases: {
            nodes: [{ tagName: "v5.1.162", isDraft: false, publishedAt: "2026-12-22T00:00:00Z" }],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
        search: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
      },
    })
  }
  if (query.includes("associatedPullRequests(")) {
    emit({
      data: {
        repository: {
          devRef: { target: { oid: "2".repeat(40) } },
          masterRef: { target: { oid: "m".repeat(40) } },
          r0: {
            name: "v5.1.162-source-state",
            target: { oid: "a".repeat(40) },
            associatedPullRequests: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
          },
        },
      },
    })
  }
}

function main(): void {
  const statePath = process.env["FAKE_GH_STATE"] ?? ""
  const logPath = process.env["FAKE_GH_LOG"] ?? ""
  const scenario = JSON.parse(readFileSync(process.env["FAKE_GH_SCENARIO"] ?? "", "utf8")) as FakeGhScenario
  const state = JSON.parse(readFileSync(statePath, "utf8")) as State
  const vars = parseVars(process.argv.slice(2))
  const callIndex = state.calls
  state.calls += 1
  appendFileSync(
    logPath,
    `${JSON.stringify({ callIndex, query: vars["query"] ?? "", cursor: vars["cursor"] ?? null, q: vars["q"] ?? null })}\n`,
  )
  const emit = (obj: unknown): never => {
    writeFileSync(statePath, JSON.stringify(state))
    process.stdout.write(JSON.stringify(obj))
    process.exit(0)
  }
  if (scenario.kind === "sequence") {
    const step = scenario.steps[Math.min(callIndex, scenario.steps.length - 1)] ?? {}
    writeFileSync(statePath, JSON.stringify(state))
    if (step.stdout) process.stdout.write(step.stdout)
    if (step.stderr) process.stderr.write(step.stderr)
    process.exit(step.exitCode ?? 0)
  }
  const query = vars["query"] ?? ""
  if (scenario.kind === "narrowing-and-edge-cases") handleNarrowing(query, vars, emit)
  if (scenario.kind === "mid-read-skew") handleMidReadSkew(query, state, emit)
  writeFileSync(statePath, JSON.stringify(state))
  process.stderr.write(`unhandled fake-gh query: ${query}\n`)
  process.exit(98)
}

main()
