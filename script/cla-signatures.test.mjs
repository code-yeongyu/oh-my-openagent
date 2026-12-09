import { expect, test } from "bun:test"
import { claCheckResult, findUnsignedAuthors } from "./cla-signatures.mjs"

// Security contract (#16404): the CLA exemption and signature match key on the numeric GitHub account id,
// never on a login a stranger can register, rename into, or prefix-match.
function github({ data, signed = [], commits = [] }) {
  const api = {
    rest: {
      repos: {
        getContent: async () => ({
          data: data ?? {
            type: "file",
            encoding: "base64",
            content: Buffer.from(JSON.stringify({ signedContributors: signed })).toString("base64"),
          },
        }),
      },
      pulls: { listCommits() {} },
    },
    paginate: async (method) => {
      if (method === api.rest.pulls.listCommits) return commits
      throw new Error("Unexpected paginated API")
    },
  }
  return api
}
const where = { owner: "owner", repo: "project", pullNumber: 42 }
const linked = (login, id) => ({
  author: { login, id },
  commit: { author: { email: `${login}@users.noreply.github.com` } },
})
const unlinked = (email) => ({ author: null, commit: { author: { email } } })
const unsignedOf = async (commits, signed) =>
  (await findUnsignedAuthors({ ...where, github: github({ commits, signed }) })).map((a) => a.login ?? a.email)

test("accounts we do not own must sign: the squatted omo-bot, prefix and suffix lookalikes, an unknown [bot] app", async () => {
  const strangers = [
    linked("omo-bot", 196265294),
    linked("botanist", 901),
    linked("dependabot-helper", 902),
    linked("github-actions-fan", 903),
    linked("evil[bot]", 904),
  ]
  expect(await unsignedOf(strangers)).toEqual([
    "omo-bot",
    "botanist",
    "dependabot-helper",
    "github-actions-fan",
    "evil[bot]",
  ])
})

test("the exemption follows the account id, not the login", async () => {
  // A stranger who registers an allowlisted login (after a rename) is not exempt; the owner renamed is.
  expect(await unsignedOf([linked("code-yeongyu", 905)])).toEqual(["code-yeongyu"])
  expect(await unsignedOf([linked("renamed-owner", 11153873)])).toEqual([])
  // Our own automation and the GitHub-operated apps, exact accounts only.
  const ours = [
    linked("sisyphus-kanye-po[bot]", 364048213),
    linked("dependabot[bot]", 49699333),
    linked("github-actions[bot]", 41898282),
  ]
  expect(await unsignedOf(ours)).toEqual([])
})

test("a commit with no linked GitHub account is unsigned under its author email, once per email", async () => {
  const commits = [unlinked("Lane@Localhost"), unlinked("lane@localhost"), linked("code-yeongyu", 11153873)]
  expect(await unsignedOf(commits)).toEqual(["lane@localhost"])
})

test("a signature counts for the account id it was recorded with, not for whoever holds that login now", async () => {
  const signed = [{ id: 1, name: "renamed-account" }]
  expect(await unsignedOf([linked("renamed-account", 2)], signed)).toEqual(["renamed-account"])
  expect(await unsignedOf([linked("anything", 1)], signed)).toEqual([])
})

// The pinned signing action records `id: committer.databaseId || ''`, so a record can carry no id. Whoever
// holds that name later is a stranger to the signature: it must not exempt them (#16404).
test("a record without an account id exempts nobody, whoever holds its name", async () => {
  for (const id of [undefined, null, "", 0, -5, "abc"]) {
    const signed = [{ id, name: "legacy-signer" }]
    expect(await unsignedOf([linked("legacy-signer", 906)], signed)).toEqual(["legacy-signer"])
  }
})

test("a signature path that is not a file fails the check instead of treating everyone as unsigned", async () => {
  await expect(findUnsignedAuthors({ ...where, github: github({ data: [] }) })).rejects.toThrow(
    "signatures/cla.json is not a file on cla-signatures",
  )
})

test("an unsigned verdict names linked and unlinked authors; a missing outcome is never a success", () => {
  const result = claCheckResult({ outcome: "success", unsigned: "true", unsignedAuthors: "@newcomer,lane@localhost" })
  expect(result.conclusion).toBe("failure")
  expect(result.summary).toContain("@newcomer")
  expect(result.summary).toContain("lane@localhost")
  expect(claCheckResult({ outcome: "success", unsigned: "true", unsignedAuthors: "" }).conclusion).toBe("failure")
  expect(claCheckResult({ outcome: "", unsigned: "false" }).conclusion).toBe("failure")
})
