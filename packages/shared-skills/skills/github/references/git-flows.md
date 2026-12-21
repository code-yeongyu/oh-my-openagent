# git and GitHub in one cell

`git` owns the clone and `client` owns GitHub. Run both in ONE cell, so a value read on one side is the value the other side acts on: **the SHA you pushed is the SHA you wait on and the SHA you merge.** A flow split over several calls re-reads state between them and acts on a head somebody else moved.

Every cell below starts from this setup. Replace `<skill-root>` as in SKILL.md.

```js
const { client } = await import("<skill-root>/scripts/sdk.ts")
const R = "/abs/path/to/clone", repo = "owner/name" // a cell's cwd is rarely the repo you mean
const git = (...args) => Bun.$`git -C ${R} ${args}`.quiet().text().then((s) => s.trim()) // a non-zero exit throws
```

Independent reads go into one `Promise.all`. Each cell returns only the fields the next decision needs.

## Where this branch stands

Before pushing, reviewing or answering "is it green": local state, the PR for this branch and its checks, in one read.

```js
const branch = await git("rev-parse", "--abbrev-ref", "HEAD")
const [local, localHead, prs] = await Promise.all([
  git("status", "--short", "--branch"),
  git("rev-parse", "HEAD"),
  client.pr.list({ repo, head: branch, state: "all", limit: 5 }),
])
const pr = prs.items[0]
const checks = pr ? await client.pr.checks({ repo, number: pr.number }) : null
return { local, pr: pr && { number: pr.number, state: pr.state, base: pr.base }, pushed: pr?.headSha === localHead, counts: checks?.counts }
```

`pushed: false` with a PR means the PR head is not your `HEAD`: you have unpushed commits, or someone else pushed.

## Push, open the PR, wait, merge

The whole delivery as one chain. `headSha` comes from the remote after the push, and nothing later re-reads it.

```js
const branch = await git("rev-parse", "--abbrev-ref", "HEAD")
await git("push", "-u", "origin", branch)
const headSha = (await git("ls-remote", "origin", `refs/heads/${branch}`)).slice(0, 40)
const pr = await client.pr.create({ repo, head: branch, base: "main", title, body })
const res = await client.pr.wait({ repo, number: pr.number, headSha, timeoutMinutes: 4 })
if (res.verdict === "pass") await client.pr.merge({ repo, number: pr.number, matchHeadSha: res.headSha })
return { number: pr.number, url: pr.url, verdict: res.verdict, failing: res.failing }
```

CI that runs longer than 4 minutes: keep the first four lines, then arm the monitor from [waiting.md](waiting.md) with the same `headSha` and merge when it reports `pass`. A later push to the same PR is the same chain without `pr.create`.

## CI is red: from the failed check to the file in your clone

```js
const { checks } = await client.pr.checks({ repo, number, only: ["fail"] })
const runIds = [...new Set(checks.map((c) => c.runId).filter(Boolean))]
const logs = await Promise.all(runIds.map((runId) => client.run.logs({ repo, runId, grep: "##\\[error\\]|\\(fail\\)|FAILED|Error:", tail: 80 })))
const lines = logs.flatMap((l) => l.items).flatMap((job) => job.lines ?? [`${job.name}: ${job.error?.kind}: ${job.error?.message}`])
const named = [...new Set(lines.join("\n").match(/[\w./-]+\.(?:ts|tsx|js|mjs|py|go|rs)\b/g) ?? [])]
const here = named.length ? (await git("ls-files", "--", ...named)).split("\n").filter(Boolean) : []
return { failed: checks.map((c) => c.name), here, lines: lines.slice(-40) }
```

`pr.checks` returns its rows in `checks`, not `items`. `here` is the files the failing logs name that exist in your clone: open those first. A check with no Actions run (`runId` null) has no log; read its `url`, or `commit.checks` then `check.annotations` for the line.

## Read someone's PR against your clone, without switching branches

```js
const pr = await client.pr.view({ repo, number, body: false })
await git("fetch", "origin", pr.base, `refs/pull/${number}/head`)
const [stat, files, reviews] = await Promise.all([
  git("diff", "--stat", `${pr.baseSha}...${pr.headSha}`),
  client.pr.files({ repo, number }),
  client.pr.reviews({ repo, number, unresolvedOnly: true }),
])
return { title: pr.title, mergeState: pr.mergeState, stat, files: files.items.map((f) => f.path), reviews }
```

After the fetch, `git show <pr.headSha>:<path>` reads any file at the PR head and `git diff <pr.baseSha>...<pr.headSha> -- <path>` shows one file's change, while your worktree stays where it was. `pr.checkout` is for when you need to run the code.

## Will it merge cleanly, and how far behind is it

```js
const pr = await client.pr.view({ repo, number, body: false })
await git("fetch", "origin", pr.base, `refs/pull/${number}/head`)
const [cmp, tree] = await Promise.all([
  client.repo.compare({ repo, base: pr.base, head: pr.headSha }),
  Bun.$`git -C ${R} merge-tree --write-tree --name-only ${pr.headSha} origin/${pr.base}`.nothrow().quiet(),
])
const out = tree.stdout.toString().split("\n")
const conflicts = tree.exitCode === 1 ? out.slice(1, out.indexOf("", 1)) : []
return { ahead: cmp.ahead, behind: cmp.behind, conflicts }
```

`merge-tree` touches neither the worktree nor the index. Exit 1 lists the conflicted paths after the tree id; exit 0 means a clean merge. `behind > 0` with no conflicts: `pr.updateBranch({ repo, number, expectedHeadSha: pr.headSha })`.

## Which pull request brought this line in

```js
const sha = await git("log", "-S", needle, "--format=%H", "-1", "--", path) // or: blame -L <a>,<b> --porcelain -- <path>
const pulls = await client.api.rest({ path: `repos/${repo}/commits/${sha}/pulls` })
return pulls.map((p) => ({ number: p.number, title: p.title, merged: p.merged_at, url: p.html_url }))
```

No typed operation maps a commit to its pull requests, so this is one of the few places `api.rest` is right. Then `pr.view({ repo, number, comments: 5 })` gives the discussion that explains the line.

## What merged since the last release

```js
const rel = await client.release.view({ repo }) // no tag: the latest
await git("fetch", "origin", "--tags", "main")
const [subjects, notes] = await Promise.all([
  git("log", "--first-parent", "--format=%h %s", `${rel.tag}..origin/main`),
  client.release.notes({ repo, tag: "v-next", previousTag: rel.tag, target: "main" }),
])
return { since: rel.tag, publishedAt: rel.publishedAt, merges: subjects.split("\n").filter(Boolean).length, subjects, notes: notes.body }
```

`release.notes` previews the notes GitHub would generate and creates nothing; `tag` may be a name that does not exist yet.

## Merge a stacked parent without closing its children

With delete-branch-on-merge, merging a parent deletes its branch, and an open child that targets it can be closed instead of retargeted. Retarget first, then merge the parent on the head you verified.

```js
const parent = await client.pr.view({ repo, number, body: false })
const children = await client.pr.list({ repo, base: parent.head, state: "open" })
for (const child of children.items) await client.pr.edit({ repo, number: child.number, base: parent.base })
await client.pr.merge({ repo, number, matchHeadSha: parent.headSha })
return { retargeted: children.items.map((c) => c.number), to: parent.base }
```

## Without js cells

The same rule holds on a shell: read the SHA once and pass it on. The CLI's exit status follows the verdict, so `&&` stops on red.

```sh
sha=$(git -C "$R" rev-parse HEAD) && git -C "$R" push -u origin HEAD
bun <skill-root>/scripts/cli.ts pr wait --repo owner/name --number 12 --head-sha "$sha" --timeout-minutes 4 \
  && bun <skill-root>/scripts/cli.ts pr merge --repo owner/name --number 12 --match-head-sha "$sha"
```
