// Runner expressions mirrored in workflow YAML. The policy tests evaluate both release and PR cases.
export const REPOSITORY = "code-yeongyu/oh-my-openagent"

export const TRUSTED_EVENT = `github.repository == '${REPOSITORY}' && (github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository)`

export const RELEASE_CI = `github.repository == '${REPOSITORY}' && github.event_name == 'workflow_dispatch' && startsWith(github.ref, 'refs/heads/release-ci/')`
const HOSTED_FALLBACK = "ubuntu-26.04"

type InstaboxSize = "small" | "medium" | "large"

/** The runs-on value of a Linux job that reserves dedicated capacity for a release dispatch. */
export function releaseRunner(size: InstaboxSize): string {
  return `\${{ ${RELEASE_CI} && github.event.inputs.hosted_linux != 'true' && 'instabox-${size}' || '${HOSTED_FALLBACK}' }}`
}

// Former opt-in labels and predicates. Policy tests exercise these inputs to ensure
// even previously trusted authors cannot opt a pull request into a paid runner.
const TRUSTED_AUTHORS = ["code-yeongyu", "sisyphus-dev-ai", "doribot-ai"] as const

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
