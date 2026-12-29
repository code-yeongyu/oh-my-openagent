import { $ } from "bun"
import { z } from "zod"
import { NPM_PACKAGES } from "../packages/web/lib/npm-downloads"
const GITHUB_REPOSITORY = "code-yeongyu/oh-my-openagent"

const NpmDownloadsSchema = z.object({
  downloads: z.number().int().nonnegative(),
})

const GitHubAssetSchema = z.object({
  download_count: z.number().int().nonnegative(),
})

const GitHubReleaseSchema = z.object({
  assets: z.array(GitHubAssetSchema),
})
const GitHubReleasesSchema = z.array(GitHubReleaseSchema)
const GitHubReleasesPayloadSchema = z.union([
  GitHubReleasesSchema,
  z.array(GitHubReleasesSchema).transform((pages) => pages.flat()),
])

type DownloadSource = "npm" | "github_release"

export type DownloadStat = {
  readonly count: number
  readonly packageName: string
  readonly source: DownloadSource
}

type StatsDeps = {
  readonly fetchJson: (url: string) => Promise<unknown>
  readonly runGhApi: () => Promise<unknown>
}

async function defaultFetchJson(url: string): Promise<unknown> {
  const response = await fetch(url)
  if (!response.ok) {
    throw new Error(`Request failed for ${url}: ${response.status}`)
  }
  return response.json()
}

async function defaultRunGhApi(): Promise<unknown> {
  const output = await $`gh api repos/${GITHUB_REPOSITORY}/releases --paginate --slurp`.text()
  return JSON.parse(output)
}

async function fetchNpmStat(packageName: string, fetchJson: StatsDeps["fetchJson"]): Promise<DownloadStat> {
  const data = NpmDownloadsSchema.parse(
    await fetchJson(`https://api.npmjs.org/downloads/point/last-week/${packageName}`),
  )
  return {
    count: data.downloads,
    packageName,
    source: "npm",
  }
}

function readGitHubReleaseDownloadStat(releasesJson: unknown): DownloadStat {
  const releases = GitHubReleasesPayloadSchema.parse(releasesJson)
  const count = releases.reduce(
    (total, release) => total + release.assets.reduce((assetTotal, asset) => assetTotal + asset.download_count, 0),
    0,
  )
  return {
    count,
    packageName: GITHUB_REPOSITORY,
    source: "github_release",
  }
}

export async function collectDownloadStats(deps: StatsDeps): Promise<readonly DownloadStat[]> {
  const npmStats = await Promise.all(NPM_PACKAGES.map((packageName) => fetchNpmStat(packageName, deps.fetchJson)))
  return [...npmStats, readGitHubReleaseDownloadStat(await deps.runGhApi())]
}

/**
 * The weekly download counts as a Markdown table for the workflow's job summary. They are not sent to PostHog: product
 * analytics reach PostHog only through the omo collector (#15976), and no PostHog insight read the former
 * omo_download_stats event.
 */
export function downloadStatsTable(stats: readonly DownloadStat[]): string {
  const rows = stats.map((stat) => `| ${stat.source} | ${stat.packageName} | ${stat.count} |`)
  return ["| source | package | downloads |", "|---|---|---|", ...rows].join("\n")
}

export async function runStats(deps: StatsDeps): Promise<number> {
  console.log(downloadStatsTable(await collectDownloadStats(deps)))
  return 0
}

if (import.meta.main) {
  const exitCode = await runStats({
    fetchJson: defaultFetchJson,
    runGhApi: defaultRunGhApi,
  })
  process.exit(exitCode)
}
