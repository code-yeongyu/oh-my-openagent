export const GITHUB_REPOSITORY = "code-yeongyu/oh-my-openagent"

/** How the last GitHub request in this isolate authenticated: `rejected` means GitHub answered 401 to GITHUB_TOKEN. */
export type GitHubAuthState = "token" | "anonymous" | "rejected"

let tokenRejected = false

export function githubAuthState(): GitHubAuthState {
  if (tokenRejected) return "rejected"
  return process.env.GITHUB_TOKEN ? "token" : "anonymous"
}

export function resetGitHubAuthStateForTests(): void {
  tokenRejected = false
}

const BASE_HEADERS = {
  Accept: "application/vnd.github+json",
  "User-Agent": "omo-web",
} as const

/**
 * Everything the site reads from GitHub is public, so GITHUB_TOKEN only raises the rate limit. GitHub answers 401 to
 * an expired or revoked token even on endpoints that work anonymously; that answer is logged as its own error and the
 * request is retried once without the token, so a lapsed secret degrades to the anonymous limit instead of taking
 * every live figure down (#16590).
 */
export async function fetchGitHub(url: string, init: RequestInit = {}): Promise<Response> {
  const token = process.env.GITHUB_TOKEN
  if (token) {
    const response = await fetch(url, {
      ...init,
      headers: { ...BASE_HEADERS, Authorization: `Bearer ${token}` },
    })
    if (response.status !== 401) {
      tokenRejected = false
      return response
    }
    tokenRejected = true
    console.error(`GITHUB_TOKEN rejected by GitHub (401); retrying without it: ${url}`)
  }
  return fetch(url, { ...init, headers: BASE_HEADERS })
}
