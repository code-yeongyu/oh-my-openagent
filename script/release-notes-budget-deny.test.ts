import { afterEach, beforeEach, expect, test } from "bun:test"
import { assertNoPrivateNames, PrivateNameLeakError } from "./changelog-release-notes"
import { fitReleaseBody } from "./release-notes-budget"

// generate-changelog prints fitReleaseBody(notes) only after assertNoPrivateNames passes on that fitted body:
// the size fit must not hide a kept private reference, and its own omitted-changes line must not trip the check.
const DENY_ENV = "RELEASE_NOTES_PRIVATE_NAMES"
let saved: string | undefined

beforeEach(() => {
  saved = process.env[DENY_ENV]
  process.env[DENY_ENV] = "acme-org/acme-svc"
})

afterEach(() => {
  if (saved === undefined) delete process.env[DENY_ENV]
  else process.env[DENY_ENV] = saved
})

test("#given notes over the size limit #when the fitted body is checked #then its omitted-changes line passes", () => {
  const notes = Array.from({ length: 40 }, (_, index) => `- change ${index}`)
  const body = fitReleaseBody(notes, "v5.1.0", 400)
  expect(body).toContain("more changes")
  expect(() => assertNoPrivateNames(body)).not.toThrow()
})

test("#given a kept note naming a private repository #when the fitted body is checked #then the leak still fails", () => {
  const notes = ["- see github.com/acme-org/acme-svc", ...Array.from({ length: 40 }, (_, index) => `- change ${index}`)]
  const body = fitReleaseBody(notes, "v5.1.0", 400)
  expect(body).toContain("acme-org/acme-svc")
  expect(() => assertNoPrivateNames(body)).toThrow(PrivateNameLeakError)
})
