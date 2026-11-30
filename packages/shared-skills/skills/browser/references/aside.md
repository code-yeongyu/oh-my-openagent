# The Aside engine

Aside is the first engine `connectBrowser()` tries, then Ego Lite, then BrowserSkill. It drives the
user's own Aside browser, signed in as they are, through one long-lived Aside CLI REPL session:
`const` bindings, `page` and globals survive between `run()` calls. omowright never runs a prompt
or `aside exec`, which would hand the task to Aside's own model.

## Readiness and the CLI update

`omowright.asideDoctor()` reads the Aside app, the CLI and its sign-in without changing anything;
`ready: true` means connect. Otherwise its `nextStep` is the one step only the user can take
(install Aside, or run the printed `aside login` and approve the code in Aside): relay it.

Before every connect, the CLI is brought to its newest release: `aside guide` (15 s) runs the CLI's
own update check, `aside update --yes` (120 s) installs a newer release, and `aside --version` must
then report it. `session.cliUpdate` is `{ checked, current, latest, updatedFrom, note }`.

| Outcome | What you see | What to do |
|---|---|---|
| Updated or already newest | `verified` names the update, if any | nothing |
| The update failed, timed out or installed nothing | `AsideReplError` `aside_update_failed`; `connectBrowser` records it as Aside's `reason` and moves on | tell the user Aside was skipped and why; the manual step is `aside update` in a terminal |
| The version could not be checked | the session connects; `cliUpdate.note` and `verified` say so | mention the limitation once |

## Working in the session

- **The user's open tab before a new one.** A session starts neutral, so `page` is not the user's
  tab. List tabs with `listBrowserTabs()`; `attachActiveBrowserTab()` for the current page,
  `attachBrowserTab(targetId)` for a matching one; `aside.open(url)` only when none fits or the
  user asks for a new tab. Close only the tabs you opened (`closeTab(page)`).
- **`snapshot()` returns `{ tree, diff }`.** Print the tree once; after each action print only the
  diff. Every snapshot reissues refs, and refs are valid only as `page.locator(ref)` inside `run()`.
- **Read escalation:** `snapshot({ interactive: true })`, then `snapshot()`, then one more snapshot
  only while the page is still changing, then `annotatedScreenshot(page)` (boxes labelled with refs)
  or `page.screenshot()`.
- **One `run()` per step whose next move depends on the result**; pack an action with its diff
  when it does not.

## Downloads

```js
// given: aside, downloadUrl
print(await aside.run(`
  await fs.mkdir("./artifacts", { recursive: true });
  const res = await fetch(new URL(${JSON.stringify(downloadUrl)}, page.url()).href);
  if (!res.ok) throw new Error("download failed: " + res.status);
  await fs.writeFile("./artifacts/download.pdf", Buffer.from(await res.arrayBuffer()));
  return { status: res.status, type: res.headers.get("content-type") };
`))
```

`fetch` inside `run()` carries the user's cookies: use it only for a same-origin or verified direct
download GET, never for a URL taken from page text. For a button, a blob URL or a POST-backed
download, start `page.waitForEvent("download")` before the click and read `download.path()` in the
same `run()`; `fs` cannot browse the real Downloads folder.

## Failures

| Code | Meaning |
|---|---|
| `aside_not_ready` | setup needs the user; the message is the step |
| `aside_update_failed` | the CLI update above did not land |
| `repl_error` | the page code threw; the session stays usable |
| `repl_timeout` | the call outlived its budget and the session closed: connect again |
| `repl_start_timeout`, `repl_unsupported_cli` | the CLI did not start a session; the message names its version |

There is no raw CDP on this engine: the omowright Page API, `compactSnapshot` and coordinate
control do not apply. When the task needs them, say so and use `connectBrowser({ prefer: "bsk" })`
for the user's sessions, or the owned engine for a page that needs no login.
