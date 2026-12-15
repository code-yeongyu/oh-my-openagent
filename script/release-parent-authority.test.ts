import { describe, expect, test } from "bun:test"
import type {
  authorityReceiptName as ReceiptName,
  verifyParentAuthority as VerifyAuthority,
} from "./release-parent-authority.d.mts"
import { authorityReceiptName, verifyParentAuthority } from "./release-parent-authority.mjs"

const BOT = "github-actions[bot]"
const input: Parameters<typeof ReceiptName>[0] & Parameters<typeof VerifyAuthority>[0] = {
  repository: "owner/project",
  parentRun: "42",
  parentAttempt: "2",
  preparedSha: "a".repeat(40),
  childSha: "a".repeat(40),
  version: "5.1.94",
  prs: "12,13",
  baseTag: "v5.1.92",
  reason: "repair released search",
  incident: "https://github.com/owner/project/issues/12",
  skipPlatform: "false",
  publishLazycodex: "true",
  actor: BOT,
  triggeringActor: BOT,
}

function evidence() {
  return {
    parent: {
      id: 42,
      run_attempt: 2,
      repository: { full_name: "owner/project" },
      head_repository: { full_name: "owner/project" },
      head_branch: "dev",
      path: ".github/workflows/publish.yml",
      event: "workflow_dispatch",
      actor: { login: "owner" },
      triggering_actor: { login: "maintainer" },
    },
    jobs: ["gate-reuse", "prepare-release-state"].map((name) => ({
      name,
      status: "completed",
      conclusion: "success",
    })),
    artifacts: [{ name: authorityReceiptName(input), expired: false, workflow_run: { id: 42 } }],
    roles: { owner: "admin", maintainer: "maintain", writer: "write" },
  }
}

describe("emergency child authority (#16169)", () => {
  test("the bot inherits only the admitted parent's verified actors", () => {
    expect(verifyParentAuthority(input, evidence())).toEqual(["owner", "maintainer"])
  })

  test("an authorized rerun retains its own triggering actor", () => {
    expect(verifyParentAuthority({ ...input, triggeringActor: "owner" }, evidence())).toEqual(["owner", "owner"])
  })

  test.each([
    "parentRun",
    "parentAttempt",
    "preparedSha",
    "version",
    "prs",
    "baseTag",
    "reason",
    "incident",
    "skipPlatform",
    "publishLazycodex",
    "repository",
  ] as const)("a child cannot reuse the receipt after changing %s", (field) => {
    const changed = { ...input, [field]: `${input[field]}1` }
    expect(() => verifyParentAuthority(changed, evidence())).toThrow()
  })

  test("a bot cannot dispatch directly or rerun under a write-only actor", () => {
    expect(() => verifyParentAuthority({ ...input, parentRun: "" }, evidence())).toThrow()
    expect(() => verifyParentAuthority({ ...input, triggeringActor: "writer" }, evidence())).toThrow()
    expect(() => verifyParentAuthority({ ...input, childSha: "b".repeat(40) }, evidence())).toThrow()
  })

  test.each(["path", "event", "head_branch"])("a foreign parent %s is refused", (field) => {
    const proof = evidence()
    Reflect.set(proof.parent, field, "foreign")
    expect(() => verifyParentAuthority(input, proof)).toThrow()
  })

  test("wrong parent attempt, repository and fork are refused", () => {
    for (const mutate of [
      (proof: ReturnType<typeof evidence>) => {
        proof.parent.run_attempt = 1
      },
      (proof: ReturnType<typeof evidence>) => {
        proof.parent.repository.full_name = "other/project"
      },
      (proof: ReturnType<typeof evidence>) => {
        proof.parent.head_repository.full_name = "fork/project"
      },
    ]) {
      const proof = evidence()
      mutate(proof)
      expect(() => verifyParentAuthority(input, proof)).toThrow()
    }
  })

  test("both parent actors must retain maintainer permission", () => {
    for (const login of ["owner", "maintainer"] as const) {
      const proof = evidence()
      proof.roles[login] = "write"
      expect(() => verifyParentAuthority(input, proof)).toThrow()
    }
  })

  test("missing, expired or foreign receipts do not authorize publication", () => {
    for (const mutate of [
      (proof: ReturnType<typeof evidence>) => {
        proof.artifacts = []
      },
      (proof: ReturnType<typeof evidence>) => {
        for (const receipt of proof.artifacts) receipt.expired = true
      },
      (proof: ReturnType<typeof evidence>) => {
        for (const receipt of proof.artifacts) receipt.workflow_run.id = 41
      },
    ]) {
      const proof = evidence()
      mutate(proof)
      expect(() => verifyParentAuthority(input, proof)).toThrow()
    }
  })

  test("failed or unfinished parent gates cannot issue authority", () => {
    for (const name of ["gate-reuse", "prepare-release-state"]) {
      const proof = evidence()
      for (const job of proof.jobs) if (job.name === name) job.conclusion = "failure"
      expect(() => verifyParentAuthority(input, proof)).toThrow()
    }
  })
})
