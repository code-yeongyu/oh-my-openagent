import { describe, expect, it } from "bun:test"
import { containsSecretLikeMaterial, redactSecretLikeMaterial, scanSecretLikeMaterial } from "./redact"

describe("secret scanner: credential assignments whose value is quoted", () => {
  const whole = [
    'password="hunter2Abrx9"',
    "api_key: 'Qx9realSecretVal'",
    "password=hunter2Abrx9",
    'secret = "hunter two words 9x"',
    "token: 'it\"s9xQ'",
  ]
  for (const text of whole) {
    it(`#given ${JSON.stringify(text)} #when scanned #then one credential_assignment spans the whole assignment`, () => {
      // when
      const matches = scanSecretLikeMaterial(text)

      // then
      expect(matches).toEqual([{ class: "credential_assignment", start: 0, end: text.length }])
      expect(redactSecretLikeMaterial(text)).toBe("***")
    })
  }

  it("#given a quoted assignment inside code #when redacted #then masking stops at the closing quote", () => {
    // given
    const code = 'connect({ password: "hunter2Abrx9", user: "bob" })'

    // when
    const masked = redactSecretLikeMaterial(code)

    // then
    expect(masked).toBe('connect({ ***, user: "bob" })')
  })

  it("#given a quoted value after a whitespace-split key #when scanned #then it is a split_credential_assignment", () => {
    // given
    const text = 'p a s s w o r d = "hunter2Abrx9"'

    // when
    const matches = scanSecretLikeMaterial(text)

    // then
    expect(matches.map((match) => match.class)).toEqual(["split_credential_assignment"])
    expect(redactSecretLikeMaterial(text)).toBe("***")
  })

  const notSecrets = [
    'password=""',
    "password: ''",
    'password: " "',
    'token = "${GITHUB_TOKEN}"',
    "api_key: '$API_KEY'",
    'secret: "process.env.SECRET"',
    "token: '{{ secrets.TOKEN }}'",
    'secret: "<your-key>"',
    'password: "changeme"',
    "token: 'null'",
    'secret: "[REDACTED]"',
  ]
  for (const text of notSecrets) {
    it(`#given ${JSON.stringify(text)} #when scanned #then it is not secret-like`, () => {
      expect(containsSecretLikeMaterial(text)).toBe(false)
    })
  }

  const stillSecrets = ['token = "${FOO}realsecret"', "password: 'process.env.X||hunter2real'"]
  for (const text of stillSecrets) {
    it(`#given ${JSON.stringify(text)} #when scanned #then the literal after the reference is still secret-like`, () => {
      expect(containsSecretLikeMaterial(text)).toBe(true)
    })
  }
})
