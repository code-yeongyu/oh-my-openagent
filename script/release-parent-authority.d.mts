export interface AuthorityBinding {
  readonly repository: string
  readonly parentRun: string
  readonly parentAttempt: string
  readonly preparedSha: string
  readonly version: string
  readonly prs: string
  readonly baseTag: string
  readonly reason: string
  readonly incident: string
  readonly skipPlatform: string
  readonly publishLazycodex: string
}

export interface AuthorityInput extends AuthorityBinding {
  readonly actor: string
  readonly triggeringActor: string
  readonly childSha: string
}

export interface AuthorityEvidence {
  readonly parent: {
    readonly id: number
    readonly run_attempt: number
    readonly repository: { readonly full_name: string }
    readonly head_repository: { readonly full_name: string }
    readonly head_branch: string
    readonly path: string
    readonly event: string
    readonly actor: { readonly login: string }
    readonly triggering_actor: { readonly login: string }
  }
  readonly jobs: readonly { readonly name: string; readonly status: string; readonly conclusion: string }[]
  readonly artifacts: readonly {
    readonly name: string
    readonly expired: boolean
    readonly workflow_run: { readonly id: number }
  }[]
  readonly roles: Readonly<Record<string, string>>
}

export function authorityReceiptName(input: AuthorityBinding): string
export function verifyParentAuthority(input: AuthorityInput, evidence: AuthorityEvidence): readonly [string, string]
