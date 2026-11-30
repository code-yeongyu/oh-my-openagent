export type EmergencyPick = { readonly number: number; readonly sha: string }

export type EmergencyPullRequest = {
  readonly merged: boolean
  readonly state: string
  readonly base: string
  readonly mergeSha: string | null
  readonly mergedAt: string | null
}

export type EmergencyAdmission = {
  readonly base: string
  readonly baseSha: string
  readonly picks: EmergencyPick[]
  readonly refusals: string[]
}

export declare function isToolingPath(path: string): boolean
export declare function parsePrs(text: string | undefined): number[]
export declare function formatPicks(picks: readonly EmergencyPick[]): string
export declare function parsePicks(text: string | undefined): EmergencyPick[]
export declare function admitEmergency(deps: {
  readonly base: string | undefined
  readonly prs: string | undefined
  readonly latestPublished: () => Promise<string | null>
  readonly published: (version: string) => Promise<boolean>
  readonly tagCommit: (tag: string) => string | null
  readonly pullRequest: (number: number) => EmergencyPullRequest
  readonly onDev: (sha: string) => boolean
}): Promise<EmergencyAdmission>
export declare function buildEmergencySource(deps: {
  readonly baseSha: string
  readonly picks: readonly EmergencyPick[]
  readonly dispatchSha: string
  readonly branch: string
  readonly git: (args: string[]) => string
  readonly log: (line: string) => void
}): string
export declare function deltaRefusals(input: { readonly changed: readonly string[]; readonly pickPaths: readonly string[] }): string[]
