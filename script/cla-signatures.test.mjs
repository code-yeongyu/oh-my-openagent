import { expect, test } from "bun:test"
import { claCheckResult, findUnsignedAuthors } from "./cla-signatures.mjs"

// The workflow replays (pr-cla-replay.test.mjs) cover the signed-by-id, allowlisted and unsigned paths;
// these cover the branches a replay of a normal PR never reaches.
function github({ data, signed = [], authors = [] }) {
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
      if (method === api.rest.pulls.listCommits) return authors.map((author) => ({ author }))
      throw new Error("Unexpected paginated API")
    },
  }
  return api
}
const where = { owner: "owner", repo: "project", pullNumber: 42 }

test("a signature recorded under the login (any case) counts even when its id differs, and authorless commits are skipped", async () => {
  const unsigned = await findUnsignedAuthors({
    ...where,
    github: github({
      signed: [{ id: 1, name: "Renamed-Account" }],
      authors: [{ login: "renamed-account", id: 2 }, null, { login: "newcomer", id: 3 }],
    }),
  })
  expect(unsigned).toEqual([{ login: "newcomer", id: 3 }])
})

test("a signature path that is not a file fails the check instead of treating everyone as unsigned", async () => {
  await expect(findUnsignedAuthors({ ...where, github: github({ data: [] }) })).rejects.toThrow(
    "signatures/cla.json is not a file on cla-signatures",
  )
})

test("an unsigned verdict without logins still fails, and a missing outcome is never a success", () => {
  expect(claCheckResult({ outcome: "success", unsigned: "true", unsignedLogins: "" }).conclusion).toBe("failure")
  expect(claCheckResult({ outcome: "", unsigned: "false" }).conclusion).toBe("failure")
})
