// The one trust predicate for dedicated (InstaBox) runners in this public repository (#16412).
//
// A job may ask for an InstaBox label only when the run belongs to this repository and its event is trusted: a push,
// a dispatch, a schedule, a workflow_call from one of those, or a pull request whose head branch lives in this
// repository. A fork pull request (and a fork's own push runs, where github.repository differs) resolves to the
// GitHub-hosted fallback, so fork code never reaches a dedicated runner. Workflows inline this exact text, because a
// job cannot read a shared expression; script/ci-runner-placement.test.ts holds every copy to it.

export const REPOSITORY = "code-yeongyu/oh-my-openagent"

export const TRUSTED_EVENT = `github.repository == '${REPOSITORY}' && (github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository)`

const HOSTED_FALLBACK = "ubuntu-26.04"

type InstaboxSize = "small" | "medium" | "large"

/** The runs-on value of a Linux job that runs on InstaBox for trusted events and on hosted Ubuntu otherwise. */
export function trustedRunner(size: InstaboxSize): string {
  return `\${{ ${TRUSTED_EVENT} && 'instabox-${size}' || '${HOSTED_FALLBACK}' }}`
}

// macOS and Windows runner switches (#16412, #16742). The repository variables OMO_MACOS_RUNNER and OMO_WINDOWS_RUNNER
// name a dedicated runner for those legs; unset (the default), or set to anything off the allow-lists below, the legs
// keep their GitHub-hosted labels. Only a run started by us may use them: a push, dispatch or schedule of this
// repository, or a pull request whose head branch lives here AND that one of TRUSTED_AUTHORS opened (#16742's rule:
// `author_association` describes a relationship, not an identity). Every other pull request, forks included, stays
// hosted. Workflows inline these exact texts; script/ci-runner-placement.test.ts holds every copy to them.

export const TRUSTED_AUTHORS = ["code-yeongyu", "sisyphus-dev-ai"] as const

export const TRUSTED_AUTHOR_EVENT = `${TRUSTED_EVENT} && (github.event_name != 'pull_request' || contains(fromJSON('${JSON.stringify(TRUSTED_AUTHORS)}'), github.event.pull_request.user.login))`

/** The labels each switch may name. InstaBox macOS is a fresh VM per job; the Blacksmith labels need its app installed. */
export const SWITCH_LABELS = {
  OMO_MACOS_RUNNER: ["instabox-macos", "blacksmith-6vcpu-macos-15"],
  OMO_WINDOWS_RUNNER: ["blacksmith-4vcpu-windows-2025", "blacksmith-8vcpu-windows-2025"],
} as const

export type RunnerSwitch = keyof typeof SWITCH_LABELS

/** The switch's label for a trusted run when the variable names an allowed one; empty otherwise. */
export function switchExpression(name: RunnerSwitch): string {
  return `${TRUSTED_AUTHOR_EVENT} && contains(fromJSON('${JSON.stringify(SWITCH_LABELS[name])}'), vars.${name}) && vars.${name}`
}

/** The runs-on value of a macOS or Windows leg: the switch's label for a trusted run, else the hosted label. */
export function switchedRunner(name: RunnerSwitch, hosted: string): string {
  return `\${{ ${switchExpression(name)} || '${hosted}' }}`
}
