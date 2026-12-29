# GitHub PR Attachment Uploads

Use this reference when a PR or issue body needs screenshots or other short-lived evidence images without committing them to the PR branch, creating a release asset, or using an external image host.

## Choosing the Compliant Path

GitHub provides no public REST or GraphQL endpoint that creates `https://github.com/user-attachments/assets/<uuid>` URLs. Pick the path that matches the target repository's policy:

1. **Repositories that require `https://github.com/user-attachments/assets/<uuid>` URLs (and forbid committing images even to hidden refs):** use the native browser file-input upload flow below.
2. **Repositories that permit hidden non-branch asset refs (`refs/pr-assets/<number>`) when no browser session is needed or available:** use the built-in `github` skill's `pr.attach` operation (`packages/shared-skills/skills/github/references/evidence-attachments.md`).

For both paths:
- Keep temporary files under `/tmp` or an untracked evidence directory such as `.omo/evidence/...`.
- Never commit generated screenshots or terminal PNGs to the PR branch.
- Never use GitHub Releases for PR evidence images.
- Never use external image hosters.
- Never evaluate page scripts to read `authenticity_token`, CSRF tokens, browser cookies, or S3 upload policy fields from GitHub's DOM.

## Path A: GitHub `user-attachments` via Native Browser File Input

> **Status: live browser upload verification pending (unverified).** Treat this flow as a documented target procedure rather than an already-proven path until a signed-in browser run confirms the returned `user-attachments/assets/<uuid>` URL.

This flow uses GitHub's own web editor upload widget in a signed-in browser session without extracting any token or cookie from the page.

### OmO Desktop built-in browser (`connectBuiltinBrowser`)

1. Open the target PR or issue page in the signed-in built-in browser (`omowright.connectBuiltinBrowser()`).
2. Take a snapshot (`page.snapshot({ interactive: true })`) and locate the comment/body editor's file input (`<input type="file">`) or edit mode textarea.
3. Attach the local image paths with `page.locator(ref).setInputFiles(paths)` so GitHub's own page code performs the upload and inserts `https://github.com/user-attachments/assets/<uuid>` Markdown into the editor textarea.
4. Wait for the `![...](https://github.com/user-attachments/assets/<uuid>)` URL(s) to appear in the editor textarea value, then read only those final `user-attachments` URLs (never read hidden inputs, cookies, or network authorization headers).
5. Either save the PR body directly or write the updated body via the built-in `github` skill's `pr.edit` operation (clearing the temporary draft comment if you uploaded via the comment box).

### Attached BrowserSkill (`connectBrowserSkill`)

If direct `setInputFiles` is unavailable on the attached browser session, navigate to the PR page and use `session.requestHelp({ prompt, targets })` so the user attaches the local image(s) through the native file picker, then read only the resulting `https://github.com/user-attachments/assets/<uuid>` URLs from the editor and finish updating the PR body.

### When No Signed-In Browser Session Is Available

If the repository strictly requires `user-attachments` URLs and no signed-in browser session is available, leave the PR with local evidence paths and state the blocker clearly. Do not fall back to scraping page tokens, releases, external hosts, or committing images to the PR branch.

## Path B: API-Only `pr.attach` (Hidden Assets Ref)

When repository policy allows non-branch asset refs (`refs/pr-assets/<number>`), call `client.pr.attach(...)` (or `bun .../github/scripts/cli.ts pr attach --repo owner/name --number <n> --files '[{"path":"...","alt":"..."}]' --append-to-body true`). Note that `pr.attach` commits blobs to `refs/pr-assets/<number>` outside every branch and returns commit-pinned `https://github.com/<owner>/<repo>/raw/<commit>/<path>` URLs rather than `user-attachments` URLs.

## Evidence Pattern

```markdown
## Visual Evidence

- ANSI terminal rendering: https://github.com/user-attachments/assets/<uuid>
- Long-line wrapping: https://github.com/user-attachments/assets/<uuid>
- Local evidence: `.omo/evidence/20260623-web-terminal-rendering/`
```
