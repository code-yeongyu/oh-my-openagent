/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { EMPTY_SUCCESS_JSON, makeFakeGhHarness } from "./fixtures/release-state-inventory-fake-gh"
import { POSIX_WORKFLOW_ONLY } from "./fixtures/workflow-shell"

describe.skipIf(POSIX_WORKFLOW_ONLY)("release-state-inventory.sh real script boundary (#17633)", () => {
  test("#given HTTP 502 once then valid GraphQL responses #when inventory runs #then it retries once and writes the snapshot", () => {
    const h = makeFakeGhHarness({
      kind: "sequence",
      steps: [
        { exitCode: 1, stderr: "gh: HTTP 502\n", stdout: "<html><body>502 Bad Gateway (ref 404)</body></html>" },
        { exitCode: 0, stdout: EMPTY_SUCCESS_JSON },
      ],
    })
    try {
      const res = h.run()
      expect(res.status, res.stderr).toBe(0)
      expect(res.calls.length).toBe(2)
      const snapshot = JSON.parse(readFileSync(join(h.outDir, "snapshot.json"), "utf8"))
      expect(snapshot.devOid).toBe("d".repeat(40))
      expect(snapshot.published).toEqual(["v5.1.162"])
    } finally {
      h.cleanup()
    }
  })

  test("#given HTTP 502 on every attempt #when inventory runs #then it stops after 3 attempts with a named error and writes no output", () => {
    const h = makeFakeGhHarness({
      kind: "sequence",
      steps: [{ exitCode: 1, stderr: "gh: HTTP 502\n" }],
    })
    try {
      const res = h.run()
      expect(res.status).not.toBe(0)
      expect(res.calls.length).toBe(3)
      expect(res.stderr).toMatch(/transient_exhausted|HTTP 502/i)
      expect(existsSync(join(h.outDir, "snapshot.json"))).toBe(false)
      expect(existsSync(join(h.outDir, "published"))).toBe(false)
      expect(existsSync(join(h.outDir, "open"))).toBe(false)
    } finally {
      h.cleanup()
    }
  })

  test("#given HTTP 403 #when inventory runs #then it fails red at once without retrying and writes no output", () => {
    const h = makeFakeGhHarness({
      kind: "sequence",
      steps: [{ exitCode: 1, stderr: "gh: Resource not accessible by integration (HTTP 403)\n" }],
    })
    try {
      const res = h.run()
      expect(res.status).not.toBe(0)
      expect(res.calls.length).toBe(1)
      expect(existsSync(join(h.outDir, "snapshot.json"))).toBe(false)
    } finally {
      h.cleanup()
    }
  })

  test("#given HTTP 200 with non-transient GraphQL errors #when inventory runs #then it fails red at once without retrying and writes no output", () => {
    const h = makeFakeGhHarness({
      kind: "sequence",
      steps: [
        {
          exitCode: 0,
          stdout: JSON.stringify({
            data: null,
            errors: [{ type: "FORBIDDEN", message: "Resource not accessible by integration" }],
          }),
        },
      ],
    })
    try {
      const res = h.run()
      expect(res.status).not.toBe(0)
      expect(res.calls.length).toBe(1)
      expect(res.stderr).toMatch(/graphql_error/i)
      expect(existsSync(join(h.outDir, "snapshot.json"))).toBe(false)
    } finally {
      h.cleanup()
    }
  })

  test("#given HTTP 200 with malformed missing repository payload #when inventory runs #then it fails red at once without retrying", () => {
    const h = makeFakeGhHarness({
      kind: "sequence",
      steps: [{ exitCode: 0, stdout: JSON.stringify({ data: { repository: null } }) }],
    })
    try {
      const res = h.run()
      expect(res.status).not.toBe(0)
      expect(res.calls.length).toBe(1)
      expect(res.stderr).toMatch(/malformed_payload/i)
      expect(existsSync(join(h.outDir, "snapshot.json"))).toBe(false)
    } finally {
      h.cleanup()
    }
  })

  test("#given HTTP 200 with GraphQL TIMEOUT error once and non-JSON HTML once #when inventory runs #then both transient classes retry and succeed", () => {
    const h = makeFakeGhHarness({
      kind: "sequence",
      steps: [
        {
          exitCode: 0,
          stdout: JSON.stringify({
            errors: [{ type: "TIMEOUT", message: "Something went wrong while executing your query." }],
          }),
        },
        { exitCode: 0, stdout: "<html><body>502 Bad Gateway</body></html>" },
        { exitCode: 0, stdout: EMPTY_SUCCESS_JSON },
      ],
    })
    try {
      const res = h.run()
      expect(res.status, res.stderr).toBe(0)
      expect(res.calls.length).toBe(3)
      const snapshot = JSON.parse(readFileSync(join(h.outDir, "snapshot.json"), "utf8"))
      expect(snapshot.published).toEqual(["v5.1.162"])
    } finally {
      h.cleanup()
    }
  })

  test("#given >100 release refs, non-source-state refs, fork PR spoof, and deleted-head landing PR #when inventory runs #then it narrows on the server, pages refs, filters forks, and includes the deleted-head PR", () => {
    const h = makeFakeGhHarness({ kind: "narrowing-and-edge-cases" })
    try {
      const res = h.run()
      expect(res.status, res.stderr).toBe(0)
      const assocCalls = res.calls.filter((c) => c.query.includes("associatedPullRequests("))
      expect(assocCalls.length).toBe(1)
      expect(assocCalls[0]?.query).toContain("v5.1.160-source-state")
      expect(assocCalls[0]?.query).toContain("v5.1.162-source-state")
      expect(assocCalls[0]?.query).not.toContain("other-branch-")

      const snapshot = JSON.parse(readFileSync(join(h.outDir, "snapshot.json"), "utf8"))
      expect(Object.keys(snapshot.refs).sort()).toEqual([
        "release/v5.1.160-source-state",
        "release/v5.1.162-source-state",
      ])
      const failed = snapshot.open.map((p: { number: number; requiredCheckFailed: boolean }) => [
        p.number,
        p.requiredCheckFailed,
      ])
      expect(failed.sort()).toEqual([
        [7002, true],
        [7004, false],
      ])

      // Two per response (classify, read), one for the ref list, two for the required checks and three for the output.
      // One per field or per ref pushed the reconciler tests over their budget on macOS (#17697).
      expect(res.jqCalls.length).toBeLessThanOrEqual(2 * res.calls.length + 6)
    } finally {
      h.cleanup()
    }
  })

  test("#given devRef moves between Query 1 and Query 2 #when inventory runs #then it re-reads for one consistent snapshot", () => {
    const h = makeFakeGhHarness({ kind: "mid-read-skew" })
    try {
      const res = h.run()
      expect(res.status, res.stderr).toBe(0)
      const snapshot = JSON.parse(readFileSync(join(h.outDir, "snapshot.json"), "utf8"))
      expect(snapshot.devOid).toBe("2".repeat(40))
    } finally {
      h.cleanup()
    }
  })
})
