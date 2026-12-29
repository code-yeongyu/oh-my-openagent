// Credentials that let a process act on the user's repositories or code-hosting account. A reflection or dream
// child edits only its memory worktree and the parent commits for it (#16172), so none of these may reach it.
// Model provider keys stay: the child needs them to run its model.
const REPOSITORY_CREDENTIAL_NAMES = new Set([
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
  "GITLAB_TOKEN",
  "SSH_AUTH_SOCK",
  "SSH_ASKPASS",
])

export function withoutRepositoryCredentials(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const scrubbed: NodeJS.ProcessEnv = {}
  for (const [name, value] of Object.entries(env)) {
    if (REPOSITORY_CREDENTIAL_NAMES.has(name.toUpperCase()) || name.toUpperCase().startsWith("GIT_")) continue
    scrubbed[name] = value
  }
  return scrubbed
}
