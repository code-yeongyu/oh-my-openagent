// The one CLA policy both entry points use (#16404): pr-automation.yml checks every PR head, cla.yml rechecks
// on signing/'recheck' comments. Both import this file from the trusted workflow commit; cla.yml's signing
// action takes the same list as a string input, pinned equal by pr-automation-workflows.test.mjs.
export const CLA_ALLOWLIST = [
  "code-yeongyu",
  "pukuba",
  "YeongYU",
  "bot*",
  "dependabot*",
  "github-actions*",
  "*[bot]",
  "sisyphus-dev-ai",
  "omo-bot",
  "web-flow",
]

const SIGNATURE_PATH = "signatures/cla.json"
const SIGNATURE_BRANCH = "cla-signatures"

function isAllowlisted(login) {
  const normalized = login.toLowerCase()
  return CLA_ALLOWLIST.some((entry) => {
    const pattern = entry.toLowerCase()
    if (pattern.startsWith("*")) return normalized.endsWith(pattern.slice(1))
    if (pattern.endsWith("*")) return normalized.startsWith(pattern.slice(0, -1))
    return normalized === pattern
  })
}

// Linked commit authors of the PR that are neither allowlisted nor recorded in the stored signatures.
export async function findUnsignedAuthors({ github, owner, repo, pullNumber }) {
  const [signatureFile, commits] = await Promise.all([
    github.rest.repos.getContent({ owner, repo, path: SIGNATURE_PATH, ref: SIGNATURE_BRANCH }),
    github.paginate(github.rest.pulls.listCommits, { owner, repo, pull_number: pullNumber, per_page: 100 }),
  ])
  if (Array.isArray(signatureFile.data) || signatureFile.data.type !== "file") {
    throw new Error(`${SIGNATURE_PATH} is not a file on ${SIGNATURE_BRANCH}`)
  }
  const signatures = JSON.parse(Buffer.from(signatureFile.data.content, signatureFile.data.encoding).toString("utf8"))
  const signed = Array.isArray(signatures.signedContributors) ? signatures.signedContributors : []
  const signedIds = new Set(signed.map((c) => Number(c.id)).filter((id) => Number.isFinite(id)))
  const signedNames = new Set(signed.map((c) => String(c.name || "").toLowerCase()).filter(Boolean))
  const contributors = new Map()
  for (const commit of commits) {
    if (commit.author?.login && commit.author?.id) {
      contributors.set(commit.author.login, { id: commit.author.id, login: commit.author.login })
    }
  }
  return [...contributors.values()].filter(
    (c) => !isAllowlisted(c.login) && !signedIds.has(c.id) && !signedNames.has(c.login.toLowerCase()),
  )
}

// Conclusion and summary come from one decision, so the summary always states the real reason.
export function claCheckResult({ outcome, unsigned, unsignedLogins }) {
  if (outcome !== "success") {
    return {
      conclusion: "failure",
      summary: `The stored-signature check did not complete (step outcome: ${outcome || "unknown"}); see the workflow run log.`,
    }
  }
  if (unsigned === "true") {
    const who = (unsignedLogins || "")
      .split(",")
      .filter(Boolean)
      .map((login) => `@${login}`)
    return {
      conclusion: "failure",
      summary: `Unsigned CLA: ${who.join(", ") || "a commit author"} must sign. Comment "I have read the CLA Document and I hereby sign the CLA" on this PR.`,
    }
  }
  return { conclusion: "success", summary: "All linked commit authors signed the CLA or are allowlisted." }
}
