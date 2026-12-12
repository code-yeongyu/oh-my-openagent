/// <reference types="bun" />
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test"
import { fetchGitHub, githubAuthState, resetGitHubAuthStateForTests } from "./github"

const URL = "https://api.github.com/repos/code-yeongyu/oh-my-openagent"
const savedToken = process.env.GITHUB_TOKEN
let sentAuth: (string | null)[]
let answerFor: (auth: string | null) => Response

beforeEach(() => {
  resetGitHubAuthStateForTests()
  sentAuth = []
  answerFor = () => Response.json({ stargazers_count: 71_000 })
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        const auth = new Headers(init?.headers).get("authorization")
        sentAuth.push(auth)
        return answerFor(auth)
      },
      { preconnect: fetch.preconnect },
    ),
  )
})

afterEach(() => {
  mock.restore()
  resetGitHubAuthStateForTests()
  if (savedToken === undefined) delete process.env.GITHUB_TOKEN
  else process.env.GITHUB_TOKEN = savedToken
})

describe("fetchGitHub authentication (#16590)", () => {
  test("a working token is sent once and reported as token", async () => {
    process.env.GITHUB_TOKEN = "good"
    const response = await fetchGitHub(URL)
    expect(response.status).toBe(200)
    expect(sentAuth).toEqual(["Bearer good"])
    expect(githubAuthState()).toBe("token")
  })

  test("a rejected token is retried anonymously and reported as rejected", async () => {
    process.env.GITHUB_TOKEN = "expired"
    answerFor = (auth) =>
      auth
        ? new Response("Bad credentials", { status: 401 })
        : Response.json({ stargazers_count: 71_000 })
    spyOn(console, "error").mockImplementation(() => {})
    const response = await fetchGitHub(URL)
    expect(await response.json()).toEqual({ stargazers_count: 71_000 })
    expect(sentAuth).toEqual(["Bearer expired", null])
    expect(githubAuthState()).toBe("rejected")
  })

  test("a token that works again clears the rejected state", async () => {
    process.env.GITHUB_TOKEN = "rotated"
    answerFor = () => new Response("Bad credentials", { status: 401 })
    spyOn(console, "error").mockImplementation(() => {})
    await fetchGitHub(URL)
    answerFor = () => Response.json({ stargazers_count: 71_000 })
    await fetchGitHub(URL)
    expect(githubAuthState()).toBe("token")
  })

  test("other upstream errors are returned as-is without a retry", async () => {
    process.env.GITHUB_TOKEN = "good"
    answerFor = () => new Response("rate limited", { status: 403 })
    expect((await fetchGitHub(URL)).status).toBe(403)
    expect(sentAuth).toEqual(["Bearer good"])
  })

  test("without a token requests go out anonymously", async () => {
    delete process.env.GITHUB_TOKEN
    await fetchGitHub(URL)
    expect(sentAuth).toEqual([null])
    expect(githubAuthState()).toBe("anonymous")
  })
})
