// The one CLA policy both entry points use (#16404): pr-automation.yml checks every PR head, cla.yml rechecks
// on signing/'recheck' comments. Both import this file from the trusted workflow commit.

// Accounts exempt from signing, matched ONLY by numeric GitHub account id: a login can be renamed, freed and
// re-registered by anyone, so no login, prefix or suffix is ever trusted. Every entry was verified on
// 2026-12-08 (#16404) through the GitHub API; the login is a comment for readers, never compared.
export const CLA_ALLOWLIST_IDS = new Set([
  11153873, // code-yeongyu: repository owner, admin collaborator
  50164908, // pukuba: sisyphuslabs organization member (#16048)
  238992291, // sisyphus-dev-ai: write collaborator, our automation account
  364048213, // sisyphus-kanye-po[bot]: GitHub App owned by the sisyphuslabs organization
  49699333, // dependabot[bot]: GitHub App owned by GitHub
  41898282, // github-actions[bot]: GitHub App owned by GitHub
  19864447, // web-flow: GitHub's committer for branch updates and edits made on github.com
])

const SIGNATURE_PATH = "signatures/cla.json"
const SIGNATURE_BRANCH = "cla-signatures"

async function readSignatures({ github, owner, repo }) {
  const { data } = await github.rest.repos.getContent({ owner, repo, path: SIGNATURE_PATH, ref: SIGNATURE_BRANCH })
  if (Array.isArray(data) || data.type !== "file")
    throw new Error(`${SIGNATURE_PATH} is not a file on ${SIGNATURE_BRANCH}`)
  const parsed = JSON.parse(Buffer.from(data.content, data.encoding).toString("utf8"))
  const records = Array.isArray(parsed.signedContributors) ? parsed.signedContributors : []
  const ids = new Set()
  const namesWithoutId = new Set()
  for (const record of records) {
    // A record carries the id of the account that signed; its name only identifies records that have no id.
    if (record.id != null && Number.isFinite(Number(record.id))) ids.add(Number(record.id))
    else if (record.name) namesWithoutId.add(String(record.name).toLowerCase())
  }
  return { ids, namesWithoutId }
}

// Commit authors of the PR that must sign: linked accounts that are neither allowlisted nor signed, and every
// author email that is linked to no GitHub account (it cannot sign until it is linked or the commit re-authored).
// Each entry carries `label`: `@login` or the author email.
export async function findUnsignedAuthors({ github, owner, repo, pullNumber }) {
  const [signatures, commits] = await Promise.all([
    readSignatures({ github, owner, repo }),
    github.paginate(github.rest.pulls.listCommits, { owner, repo, pull_number: pullNumber, per_page: 100 }),
  ])
  const unsigned = new Map()
  for (const commit of commits) {
    const account = commit.author
    if (account?.id) {
      const signed =
        CLA_ALLOWLIST_IDS.has(account.id) ||
        signatures.ids.has(account.id) ||
        signatures.namesWithoutId.has(String(account.login).toLowerCase())
      if (!signed)
        unsigned.set(`id:${account.id}`, { id: account.id, login: account.login, label: `@${account.login}` })
      continue
    }
    const email = String(commit.commit?.author?.email || "").toLowerCase()
    const label = email || `commit ${String(commit.sha || "").slice(0, 10)}`
    unsigned.set(`email:${label}`, { email: label, label })
  }
  return [...unsigned.values()]
}

// Conclusion and summary come from one decision, so the summary always states the real reason.
export function claCheckResult({ outcome, unsigned, unsignedAuthors }) {
  if (outcome !== "success") {
    return {
      conclusion: "failure",
      summary: `The stored-signature check did not complete (step outcome: ${outcome || "unknown"}); see the workflow run log.`,
    }
  }
  if (unsigned === "true") {
    const who = (unsignedAuthors || "").split(",").filter(Boolean)
    return {
      conclusion: "failure",
      summary:
        `Unsigned CLA: ${who.join(", ") || "a commit author"} must sign. Comment "I have read the CLA Document and I ` +
        `hereby sign the CLA" on this PR; a commit whose author email is linked to no GitHub account must be ` +
        "re-authored with a linked email.",
    }
  }
  return { conclusion: "success", summary: "All commit authors signed the CLA or are allowlisted." }
}
