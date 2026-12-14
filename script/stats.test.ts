import { describe, expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { collectDownloadStats, downloadStatsTable } from "./stats"

describe("download stats automation", () => {
  test("#given package and release counts #when collected #then stats use aggregate download sources", async () => {
    // given
    const stats = await collectDownloadStats({
      fetchJson: async (url) => ({ downloads: url.includes("lazycodex-ai") ? 30 : 10 }),
      runGhApi: async () => [
        { assets: [{ download_count: 4 }, { download_count: 6 }] },
        { assets: [{ download_count: 9 }] },
      ],
    })

    // when
    const table = downloadStatsTable(stats)

    // then
    expect(table.split("\n")).toContain("| github_release | code-yeongyu/oh-my-openagent | 19 |")
    expect(stats.filter((stat) => stat.source === "npm").map((stat) => stat.packageName)).toEqual([
      "oh-my-opencode",
      "oh-my-openagent",
      "omo-ai",
      "lazycodex-ai",
    ])
    expect(table).not.toMatch(/posthog|api_key/i)
  })

  test("#given slurped GitHub release pages #when collected #then stats aggregate every page", async () => {
    // given
    const stats = await collectDownloadStats({
      fetchJson: async () => ({ downloads: 1 }),
      runGhApi: async () => [
        [{ assets: [{ download_count: 4 }, { download_count: 6 }] }],
        [{ assets: [{ download_count: 9 }] }],
      ],
    })

    // when
    const githubStat = stats.find((stat) => stat.source === "github_release")

    // then
    expect(githubStat).toEqual({
      count: 19,
      packageName: "code-yeongyu/oh-my-openagent",
      source: "github_release",
    })
  })

  test("#given stats workflow #when inspected #then it is weekly manual, read-only, and sends nothing to PostHog", async () => {
    // given
    const workflow = await readFile(".github/workflows/stats.yml", "utf8")

    // when / then
    expect(workflow).toContain('cron: "0 0 * * 0"')
    expect(workflow).toContain("workflow_dispatch:")
    expect(Object.keys((Bun.YAML.parse(workflow) as { on: Record<string, unknown> }).on).sort()).toEqual([
      "schedule",
      "workflow_dispatch",
    ])
    expect(workflow).toContain("contents: read")
    expect(workflow).toContain('bun run script/stats.ts >> "$GITHUB_STEP_SUMMARY"')
    expect(workflow).not.toContain("POSTHOG_KEY")
  })
})
