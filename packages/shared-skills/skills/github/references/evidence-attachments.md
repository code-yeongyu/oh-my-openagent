# PR body evidence attachments

When a PR body needs screenshots or terminal PNGs, attach them with `pr.attach`. It needs only the API token the skill already uses: no browser session, no page script, and no web form token.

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
- It returns `markdown` (and one `url` per image) that embeds each image by its commit-pinned `https://github.com/<owner>/<repo>/raw/<commit>/<path>` URL. With `appendToBody: true` the Markdown is appended to the PR body; otherwise place it yourself with `pr.edit` after reading the body back with `pr.view`.
- Limits: PNG, JPEG, GIF or WebP (checked from the file's bytes), up to 10 images per call, 10 MiB each and 25 MiB together. A file over a limit or not an image is refused before anything is written.
- Readers need read access to the repository to see the images, so on a private repository they render only for its collaborators.

Never commit temporary images to the PR branch, never use GitHub Releases for PR evidence, and never use external image hosts.
