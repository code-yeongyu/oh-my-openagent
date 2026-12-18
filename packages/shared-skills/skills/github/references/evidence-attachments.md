# PR body evidence attachments

GitHub has no public REST or GraphQL API for `https://github.com/user-attachments/assets/<uuid>` uploads. Choose the policy-compliant path that matches the target repository's rules:

## 1. GitHub `user-attachments` URLs (required when a repo forbids asset-ref commits)

> **Status: live browser upload verification pending (unverified).** Do not treat this flow as already proven until a signed-in browser run confirms `setInputFiles` produces a `user-attachments/assets/<uuid>` URL.

Use the `browser` skill on a signed-in GitHub PR or issue page without extracting any CSRF token, `authenticity_token`, cookie, or S3 upload policy from the DOM:

- **OmO Desktop built-in browser (`omowright.connectBuiltinBrowser()`):** open the PR page, snapshot interactive controls, locate the editor's `<input type="file">`, and call `page.locator(ref).setInputFiles(paths)` so GitHub's own UI uploads the file(s) and inserts `https://github.com/user-attachments/assets/<uuid>` Markdown into the editor. Read only the resulting `user-attachments` URLs and update the PR body with `pr.edit` (or save in the UI).
- **Attached BrowserSkill (`connectBrowserSkill()`):** if direct `setInputFiles` is unavailable, open the PR page and ask the user to select the local file(s) via `session.requestHelp(...)`, then read only the resulting `user-attachments` URLs from the editor.
- **No signed-in browser available:** if the repository strictly requires `user-attachments` URLs, leave the PR with local evidence paths and state the blocker rather than using releases, external hosts, or committing images.

## 2. API-only `pr.attach` (when repo policy allows hidden non-branch asset refs)

When no browser session is needed or available and repository policy allows non-branch asset refs (`refs/pr-assets/<number>`), attach images with `pr.attach`. It needs only the API token the skill already uses: no browser session, no page script, and no web form token.

```js
const { markdown } = await client.pr.attach({
  repo: "owner/name",
  number: 123,
  files: [{ path: "/tmp/evidence/after.png", alt: "after: the dialog keeps focus" }],
  appendToBody: true,
})
```

What it does:

- Each image is committed to an assets ref outside every branch and tag (default `refs/pr-assets/<number>`), under a content-addressed path, as one commit per call. The PR's own branch never carries an image, and a branch list never shows the ref.
- It returns `markdown` (and one `url` per image) that embeds each image by its commit-pinned `https://github.com/<owner>/<repo>/raw/<commit>/<path>` URL (not a `user-attachments` URL). With `appendToBody: true` the Markdown is appended to the PR body; otherwise place it yourself with `pr.edit` after reading the body back with `pr.view`.
- Limits: PNG, JPEG, GIF or WebP (checked from the file's bytes), up to 10 images per call, 10 MiB each and 25 MiB together. A file over a limit or not an image is refused before anything is written.
- Readers need read access to the repository to see the images, so on a private repository they render only for its collaborators.

Never commit temporary images to the PR branch, never extract `authenticity_token` or cookies from the GitHub page, never use GitHub Releases for PR evidence, and never use external image hosts.
