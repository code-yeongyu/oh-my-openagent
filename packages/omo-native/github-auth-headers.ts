// The GitHub REST API takes a personal token as a bearer value. GitHub is not the omo sync service, so this header
// is deliberately outside syncRequestHeaders(); the sync-header audit (#13691) exempts exactly this file.
export function githubAuthHeaders(token: string | undefined): Record<string, string> {
  return token ? { Authorization: `Bearer ${token}` } : {}
}
