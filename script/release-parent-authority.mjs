import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { appendFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { promisify } from "node:util"
import { pathToFileURL } from "node:url"

const run = promisify(execFile)
const BOT = "github-actions[bot]"
const loginPattern = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/
const privileged = (role) => role === "admin" || role === "maintain"

// The artifact is issued by the parent's own Actions runtime, not supplied by the child.
// Its name binds every value that can change what the tagged publication does.
export function authorityReceiptName(input) {
  if (!/^[1-9]\d*$/.test(input.parentRun) || !/^[1-9]\d*$/.test(input.parentAttempt))
    throw new Error("a parent run and attempt are required")
  if (!/^[0-9a-f]{40}$/.test(input.preparedSha)) throw new Error("a full prepared source SHA is required")
  const values = [
    input.repository,
    input.parentRun,
    input.parentAttempt,
    input.preparedSha,
    input.version,
    input.prs,
    input.baseTag,
    input.reason,
    input.incident,
    input.skipPlatform,
    input.publishLazycodex,
  ]
  if (values.some((value) => typeof value !== "string" || value === ""))
    throw new Error("the emergency authority binding is incomplete")
  const digest = createHash("sha256").update(JSON.stringify(values)).digest("hex")
  return `emergency-authority-${input.parentAttempt}-${digest}`
}

export function verifyParentAuthority(input, evidence) {
  const name = authorityReceiptName(input)
  const { parent, jobs, artifacts, roles } = evidence
  if (input.actor !== BOT) throw new Error("parent authority is only for the internal workflow bot")
  if (input.childSha !== input.preparedSha) throw new Error("child SHA differs from prepared source")
  if (
    String(parent.id) !== input.parentRun ||
    String(parent.run_attempt) !== input.parentAttempt ||
    parent.repository?.full_name !== input.repository ||
    parent.head_repository?.full_name !== input.repository ||
    parent.path !== ".github/workflows/publish.yml" ||
    parent.event !== "workflow_dispatch" ||
    parent.head_branch !== "dev"
  )
    throw new Error("parent is not the named publish.yml attempt on this repository's dev branch")
  const actors = [parent.actor?.login, parent.triggering_actor?.login]
  if (actors.some((login) => !loginPattern.test(login ?? "") || !privileged(roles[login])))
    throw new Error("parent actor and triggering actor must still have admin or maintain permission")
  if (
    input.triggeringActor !== BOT &&
    (!loginPattern.test(input.triggeringActor) || !privileged(roles[input.triggeringActor]))
  )
    throw new Error("child rerun requires admin or maintain permission")
  for (const name of ["gate-reuse", "prepare-release-state"]) {
    if (!jobs.some((job) => job.name === name && job.status === "completed" && job.conclusion === "success"))
      throw new Error(`parent ${name} did not succeed`)
  }
  if (
    !artifacts.some(
      (artifact) =>
        artifact.name === name && artifact.expired === false && String(artifact.workflow_run?.id) === input.parentRun,
    )
  )
    throw new Error("parent has no unexpired authority receipt for these exact release inputs")
  return [actors[0], input.triggeringActor === BOT ? actors[1] : input.triggeringActor]
}

function binding(env, command) {
  return {
    repository: env.GITHUB_REPOSITORY ?? env.REPOSITORY,
    parentRun: command === "receipt" ? env.GITHUB_RUN_ID : env.EMERGENCY_PARENT_RUN,
    parentAttempt: command === "receipt" ? env.GITHUB_RUN_ATTEMPT : env.EMERGENCY_PARENT_ATTEMPT,
    preparedSha: env.RELEASE_SHA ?? env.PREPARED_RELEASE_SHA,
    version: env.VERSION,
    prs: env.EMERGENCY_PRS,
    baseTag: env.EMERGENCY_BASE_TAG,
    reason: env.EMERGENCY_REASON,
    incident: env.EMERGENCY_INCIDENT,
    skipPlatform: env.SKIP_PLATFORM,
    publishLazycodex: env.PUBLISH_LAZYCODEX,
    actor: env.ACTOR,
    triggeringActor: env.TRIGGERING_ACTOR,
    childSha: env.GITHUB_SHA,
  }
}

async function main() {
  const command = process.argv[2]
  const env = process.env
  const input = binding(env, command)
  const name = authorityReceiptName(input)
  if (command === "receipt") {
    writeFileSync(join(env.RUNNER_TEMP, "emergency-authority.txt"), `${name}\n`)
    appendFileSync(env.GITHUB_OUTPUT, `name=${name}\n`)
    return
  }
  if (command !== "verify") throw new Error("usage: release-parent-authority.mjs receipt|verify")
  const api = async (path) => JSON.parse((await run("gh", ["api", path], { maxBuffer: 8 * 1024 * 1024 })).stdout)
  const prefix = `repos/${input.repository}/actions/runs/${input.parentRun}`
  const [parent, jobPages, artifactPages] = await Promise.all([
    api(`${prefix}/attempts/${input.parentAttempt}`),
    api(`${prefix}/attempts/${input.parentAttempt}/jobs?per_page=100`),
    api(`${prefix}/artifacts?per_page=100`),
  ])
  const roles = {}
  for (const login of new Set([parent.actor?.login, parent.triggering_actor?.login, input.triggeringActor])) {
    if (!loginPattern.test(login ?? "")) continue
    roles[login] = (await api(`repos/${input.repository}/collaborators/${login}/permission`)).role_name
  }
  const actors = verifyParentAuthority(input, {
    parent,
    jobs: jobPages.jobs,
    artifacts: artifactPages.artifacts,
    roles,
  })
  console.log(actors.join(" "))
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => {
    console.error(`::error::Emergency parent authority refused: ${error.message}`)
    process.exitCode = 1
  })
}
