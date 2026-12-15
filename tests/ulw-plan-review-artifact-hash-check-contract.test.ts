import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const repoRoot = join(import.meta.dir, "..")

// #10137: no harness gives a reviewer a read tool with a descriptor-relative no-follow open, so the old
// descriptor-first step could never pass on a read-only host and every round ended INCONCLUSIVE. The
// contract now binds the review through a SHA-256 the parent computes with its provided shell tool, and
// a content-only verdict never counts as approval.
const surfaces = [
  {
    name: "shared (OpenCode Ultimate)",
    workflowPath: join(repoRoot, "packages", "shared-skills", "skills", "ulw-plan", "references", "full-workflow.md"),
  },
  {
    name: "omo-senpi",
    workflowPath: join(repoRoot, "packages", "omo-senpi", "skills", "ulw-plan", "references", "full-workflow.md"),
  },
  {
    name: "Codex component",
    workflowPath: join(
      repoRoot,
      "packages",
      "omo-codex",
      "plugin",
      "components",
      "ultrawork",
      "skills",
      "ulw-plan",
      "references",
      "full-workflow.md",
    ),
  },
] as const

type HashCheck = {
  computed_by: string
  tool: string
  run_from: string
  precheck: string
  commands: string[]
  runs: string[]
  pass_requires: string
  on_mismatch: string
}

type CompletionEvidence = Partial<Record<string, boolean>>

function readJsonContract(workflow: string, contractName: string): Record<string, unknown> {
  const fence = "```"
  const pattern = new RegExp(`<!-- ${contractName} -->\\s*${fence}json\\s*([\\s\\S]*?)\\s*${fence}`)
  const match = workflow.match(pattern)
  if (!match?.[1]) throw new Error(`missing ${contractName}`)
  return JSON.parse(match[1]) as Record<string, unknown>
}

function isApproved(intake: Record<string, unknown>, evidence: CompletionEvidence): boolean {
  const required = intake.approval_requires as string[]
  return required.length > 0 && required.every((item) => evidence[item] === true)
}

// Runs the contract's hash command exactly as the parent's shell tool would, from the workspace root.
async function runProvidedHash(check: HashCheck, workspaceRoot: string, target: string): Promise<string> {
  const command = check.commands.find((candidate) => Bun.which(candidate.split(" ")[0] ?? "") !== null)
  if (!command) throw new Error("no contract hash command is available on this host")
  const proc = Bun.spawn(["sh", "-c", command.replaceAll("<literal-target>", `'${target}'`)], {
    cwd: workspaceRoot,
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
  expect(exitCode).toBe(0)
  return stdout.trim().split(/\s+/)[0] ?? ""
}

describe("#given a reviewer whose provided read tool has no descriptor-relative open (#10137)", () => {
  for (const surface of surfaces) {
    const workflow = readFileSync(surface.workflowPath, "utf8")
    const intake = readJsonContract(workflow, "ulw-plan-review-intake-contract")
    const check = intake.artifact_hash_check as HashCheck

    test(`#then ${surface.name} asks the reviewer only for a read the provided read tool can do`, () => {
      expect(intake.read_mechanism).toBe("provided_read_tool_exact_target")
      expect(intake.pre_read_validation).toEqual(["workspace_relative_canonical_equality"])
      expect(intake.drift_conditions as string[]).not.toContain("ancestor_descriptor_mismatch")
    })

    test(`#then ${surface.name} keeps the SHA-256 check on the parent's provided shell tool`, () => {
      expect(check.computed_by).toBe("parent")
      expect(check.tool).toBe("provided_shell_tool")
      expect(check.runs).toEqual(["before_dispatch", "on_completion"])
      expect(check.pass_requires).toBe("live_sha256_equals_artifact_identity")
      expect(check.on_mismatch).toBe("INCONCLUSIVE")
      expect(intake.reviewer_digest_echo).toBe("binding_echo_not_verification")
    })

    test(`#when ${surface.name} hashes the unchanged plan through the provided tool #then the hash check passes and only then approves`, async () => {
      const workspaceRoot = mkdtempSync(join(tmpdir(), "ulw-plan-hash-check-"))
      try {
        const target = ".omo/plans/example.md"
        mkdirSync(join(workspaceRoot, ".omo", "plans"), { recursive: true })
        const bytes = "# Example plan\n\n- [ ] 1. Do the thing\n"
        writeFileSync(join(workspaceRoot, target), bytes)
        const artifactIdentity = await runProvidedHash(check, workspaceRoot, target)
        expect(artifactIdentity).toBe(createHash("sha256").update(bytes).digest("hex"))

        const liveHash = await runProvidedHash(check, workspaceRoot, target)
        const evidence: CompletionEvidence = {
          reviewer_okay: true,
          required_echo_matches: true,
          receipt_identity_match: true,
          artifact_hash_check_pass: liveHash === artifactIdentity,
        }
        expect(isApproved(intake, evidence)).toBe(true)

        writeFileSync(join(workspaceRoot, target), `${bytes}- [ ] 2. Added after dispatch\n`)
        const driftedHash = await runProvidedHash(check, workspaceRoot, target)
        expect(isApproved(intake, { ...evidence, artifact_hash_check_pass: driftedHash === artifactIdentity })).toBe(
          false,
        )
      } finally {
        rmSync(workspaceRoot, { recursive: true, force: true })
      }
    })

    test(`#when ${surface.name} receives a plain content review with an OKAY verdict #then it is not a pass`, () => {
      expect(intake.content_only_review).toBe("rejected")
      expect(intake.approval_requires as string[]).toContain("artifact_hash_check_pass")
      expect(intake.approval_requires as string[]).toContain("receipt_identity_match")
      expect(isApproved(intake, { reviewer_okay: true })).toBe(false)
      expect(isApproved(intake, { reviewer_okay: true, required_echo_matches: true })).toBe(false)
    })
  }
})
