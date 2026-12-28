import { expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"

const workflow = (name) =>
  readFile(fileURLToPath(new URL(`../../../.github/workflows/${name}`, import.meta.url)), "utf8")

test("web-deploy passes the missing-history reason only for workflow_dispatch: a push always sends an empty value", async () => {
  const text = await workflow("web-deploy.yml")
  expect(text).toContain(
    "ACCEPT_MISSING_ASSET_HISTORY: ${{ github.event_name == 'workflow_dispatch' && inputs.missing_history_reason || '' }}",
  )
  expect(text.match(/ACCEPT_MISSING_ASSET_HISTORY:/g)).toHaveLength(1)
  expect(text).toContain("--bootstrap-current")
})

test("web-deploy skips pushes to master: production deploys from dev only", async () => {
  const parsed = Bun.YAML.parse(await workflow("web-deploy.yml"))
  expect(parsed.jobs.build.if).toBe(
    "github.repository == 'code-yeongyu/oh-my-openagent' && github.ref != 'refs/heads/master'",
  )
  expect(parsed.jobs.deploy.if).toBe(
    "github.repository == 'code-yeongyu/oh-my-openagent' && github.ref != 'refs/heads/master' && inputs.dry_run != true",
  )
  expect(parsed.jobs.deploy.needs).toBe("build")
  expect(parsed.jobs.deploy.environment.name).toBe("omo-production")
  expect(parsed.on.push.branches).toContain("dev")
})
