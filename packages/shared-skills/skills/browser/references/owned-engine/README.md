# The owned engine

A browser **your code launches and owns**, driven over CDP by omowright with its own profile. The
opposite of the attached engine: no user logins, full control.

For an unattended task on a fresh profile, use `withManagedChromium` from the browser skill loader
instead of constructing pipe arguments manually. Keep the whole flow inside the callback: it closes
the browser and deletes the private `0700` profile even on failure, and on macOS `omowright` 0.5.4+
automatically supplies `--use-mock-keychain` so unattended `connectPipe` launches do not stall on an
interactive Keychain prompt. Do not use this for a persistent session or to replace an attached browser.

```js
const { loadOmowright } = await import("<skill-root>/scripts/omowright.mjs")
const { omowright, findManagedChromiumPath, withManagedChromium } = await loadOmowright()
const binary = findManagedChromiumPath()
await withManagedChromium(binary, async (browser) => {
  const page = await browser.newTab("https://example.com/")
  const tree = omowright.compactSnapshot(await page.snapshot())   // ALWAYS compact before a model reads it
  await page.locator("e3").click()                                 // refs come straight from the snapshot
  await Bun.write("shot.png", await page.screenshot())
})
```

`connectPipe` launches over `--remote-debugging-pipe`: no listening port, stdio drained, the
process reaped on `close()`. `connect("http://127.0.0.1:<port>")` attaches to the DevTools endpoint
of a browser something else launched; attaches to the same browser in one process share one
connection, and `close()` releases only your handle (the last release disconnects).
On macOS, `connectPipe` owns a fresh disposable `0700` profile with `--use-mock-keychain` and rejects
caller-supplied `--user-data-dir`, `--profile-directory`, or `--use-mock-keychain`. Persistent profile
APIs (`connectCloakProfile({ profileDir })`, `launchAppBrowser`, `hostAppBrowser`) remain intact.

## When it is the right engine

| Reason | Why the attached engine cannot |
|---|---|
| A throwaway or pinned synthetic profile | the attached engine is the user's real profile |
| Bot-scoring or fingerprint evasion | you do not get to configure the user's browser |
| Solving a challenge widget programmatically | needs coordinate control and OCR |
| Reading the network instead of the DOM | needs request interception on your own target |
| A QA flight trace (steps, HAR, screenshots) | recording someone's real session is not acceptable |
| Headless or unattended runs | the user's browser is on their desk |

For anything that needs the user's login, the attached engine wins. For extracting text from a
blocked URL, neither: use the `ultimate-browsing` skill.

## The page

`OmOPage` is Playwright-shaped: `goto`, `snapshot`, `locator(ref | css)`, `click`, `fill`,
`press`, `hover`, `check`, `selectOption`, `dragTo`, `setInputFiles`, `screenshot`, `pdf`,
`evaluate`, `keyboard`, `mouse`, `frameLocator`, `getByRole` / `getByText` / `getByLabel`, and the
waits `waitForFunction(fn, arg, { timeout })`, `waitForResponse` / `waitForRequest`, `waitForURL`,
`waitForLoadState`, `locator.waitFor`. `page.emulateMedia({ colorScheme, reducedMotion })` sets
media features; raw `Emulation.*` CDP is never needed. A snapshot is an accessibility tree
with virtual refs (`[ref=e3]`, cross-origin frames as `f1e3`); `compactSnapshot()` drops the refs
map, about half the bytes. Readiness is a content probe (body plus interactive elements, landmarks
or text), not a timer; `goto(url, { waitUntil: "commit" })` is the escape hatch for empty pages.

## Reference

- [ladder.md](ladder.md) — the escalation ladder, viewport pinning, `createCua`, `createCaptcha`
- [network.md](network.md) — `createNetworkSnoop`, `collectWhileScrolling`, `createTrace`, `createRoutes`
- [frames-and-humans.md](frames-and-humans.md) — `snapshotWithFrames`, `describeLayers`, dialog policy, `emulate`, `requestHuman`

The omowright repository's own agent guide and its `presets/*`
is the authoritative, longer treatment of each; these pages are the routing summary.
