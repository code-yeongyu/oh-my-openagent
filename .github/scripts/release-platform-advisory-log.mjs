// Pure helpers of release-platform-advisory-issues.mjs: which tests a job log reports failed, and the issue title for one.

const MAX_TITLE = 240

// bun prints each failed test as "(fail) <describe > test> [12.34ms]" after GitHub's timestamp column.
export function failedTests(log) {
  const tests = new Set()
  for (const raw of log.split("\n")) {
    const line = raw.replace(/^\S+Z /, "").replace(/\r$/, "")
    const match = /^\(fail\) (.+?)(?: \[[\d.]+m?s\])?$/.exec(line)
    if (match) tests.add(match[1])
  }
  return [...tests]
}

export function issueTitle(job, test) {
  const platform = /windows/i.test(job) ? "Windows" : "macOS"
  const title = `Platform red (${platform}): ${test}`
  return title.length > MAX_TITLE ? `${title.slice(0, MAX_TITLE - 3)}...` : title
}
