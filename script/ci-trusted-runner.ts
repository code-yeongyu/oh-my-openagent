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
