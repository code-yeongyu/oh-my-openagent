import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test"
import { commit, createRepo, removeTempDirs } from "./hooks.test-support"
import { scanSecretLikeMaterial } from "../sync/redact"

afterEach(removeTempDirs)

if (process.platform === "win32") setDefaultTimeout(30000)

// The hook and the TypeScript gates must agree (#10385, #11130): a note that only refers to a credential commits
// through the hook exactly as the reflection gate accepts it, and a real value is still refused by both. Each line
// runs through the scanner and through the installed pre-commit hook on a real commit.
const references = [
  'const body = JSON.stringify({ password: process.env.TH_PASSWORD || "" })',
  "client_secret=[FILTERED]",
  "Authorization: Bearer <key>",
  "token: $GITHUB_TOKEN",
  "token: process.env.GITHUB_TOKEN",
  'secret: os.environ["SECRET"]',
  "api_key: env.API_KEY",
  "Authorization: Bearer $TOKEN",
  // single-quoted lookups, quoted references and comma-separated assignments (#11130)
  "api_key = os.environ.get('OPENAI_API_KEY')",
  "token: os.environ['X']",
  'TOKEN="$GITHUB_TOKEN"',
  "token=$FOO,api_key=$BAR",
  "Authorization: Bearer '$TOKEN'",
  // a reference ends at a closing bracket, so what follows it is not part of the value (#11130)
  "token: $FOO}realsecret",
  "token: ${FOO}}realsecret",
  "token: [REDACTED]]realsecret",
  "token={{ secrets.GITHUB_TOKEN }}",
]

const credentials = [
  "password: hunter2Abrx9",
  '"password": "hunter2Abrx9"',
  "'api_key': 'Qx9realSecretVal'",
  '"token":"Qx9realSecretVal"',
  "token=nullable-9fQ2xK7",
  "Authorization: Bearer abcdef123456",
  // a reference-looking tail after the real value must not hide it (#10528 review)
  "password=hunter2Xyz9Qreal:true",
  "api_key=Qx9realSecretVal=env.",
  "token=s3cr3tRealValue:$HOME",
  // a value that only STARTS with a reference token still carries a literal secret
  "password=process.env.X||hunter2real",
  "token={{x}}realsecretvalue",
  // a literal glued after a balanced reference (#10528 delta review)
  "token: ${FOO}realsecret",
  "token: [FILTERED]realsecret",
  // a real value next to a reference is still refused (#11130)
  "token=$FOO,api_key=Qx9realSecretVal",
  "token: os.environ['X'],password=hunter2Abrx9",
  "api_key = os.environ.get(OPENAI_API_KEY)",
  "Authorization: Bearer $TOKEN,token=hunter2Abrx9",
  "token={{ unclosed",
  // a keyword glued to a word prefix carries a credential of six characters or more (#11130)
  "client_secret=abcDEF123456",
  "mytoken=s3cr3tRealValue",
]

async function hookRefuses(line: string): Promise<boolean> {
  const dir = await createRepo()
  const result = await commit(dir, { "reference/note.md": `---\ndescription: Note\n---\n\n${line}\n` })
  if (result.code === 0) return false
  expect(result.stderr).toContain("secret-like content")
  return true
}

describe("pre-commit hook and TypeScript scanner parity on credential references", () => {
  for (const [line, refused] of [
    ...references.map((line) => [line, false] as const),
    ...credentials.map((line) => [line, true] as const),
  ]) {
    it(`#given ${JSON.stringify(line)} #when scanned and committed #then both gates ${refused ? "refuse" : "accept"} it`, async () => {
      expect({ scanner: scanSecretLikeMaterial(line).length > 0, hook: await hookRefuses(line) }).toEqual({
        scanner: refused,
        hook: refused,
      })
    })
  }
})
