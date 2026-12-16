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

  it("#given a JSON object with a quoted credential key #when redacted #then only the value between its quotes is masked", () => {
    // given
    const json = '{"apiKey":"sk-proj-abcDEF123_456","url":"https://example.com/x"}'

    // when
    const masked = redactSecretLikeMaterial(json)

    // then
    expect(masked).toBe('{"apiKey":"***","url":"https://example.com/x"}')
  })

  it("#given a JSON password holding an escaped quote #when redacted #then the whole value is masked and the next member survives", () => {
    // given
    const json = String.raw`{"password":"abc\"SuffixExample9","user":"keepme"}`

    // when
    const masked = redactSecretLikeMaterial(json)

    // then
    expect(masked).toBe('{"password":"***","user":"keepme"}')
    expect(masked).not.toContain("SuffixExample9")
  })

  it("#given an even backslash run before a quote #when redacted #then that quote closes the value", () => {
    // given
    const json = String.raw`{"password":"abcdef\\","user":"keepme"}`

    // when
    const masked = redactSecretLikeMaterial(json)

    // then
    expect(masked).toBe('{"password":"***","user":"keepme"}')
  })

  it("#given an odd backslash run before a quote #when redacted #then the escaped quote stays inside the value", () => {
    // given
    const text = String.raw`token = "a\\\"bcSuffix9" next`

    // when
    const masked = redactSecretLikeMaterial(text)

    // then
    expect(masked).toBe("*** next")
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

describe("secret scanner: credential assignments whose key is quoted", () => {
  const keyed = [
    '"password": "hunter2Abrx9"',
    "'api_key': 'Qx9realSecretVal'",
    '"token":"Qx9realSecretVal"',
    '"secret": hunter2Abrx9',
    "'pwd': \"hunter2Abrx9\"",
  ]
  for (const text of keyed) {
    it(`#given ${JSON.stringify(text)} #when scanned #then one credential_assignment runs from the keyword to the end`, () => {
      // when
      const matches = scanSecretLikeMaterial(text)

      // then
      expect(matches).toEqual([{ class: "credential_assignment", start: 1, end: text.length }])
    })
  }

  it("#given a JSON object carrying a password #when redacted #then the value is masked and the other members survive", () => {
    // given
    const json = '{"user":"bob","password":"hunter2Abrx9","n":3}'

    // when
    const masked = redactSecretLikeMaterial(json)

    // then
    expect(masked).toBe('{"user":"bob","password":"***","n":3}')
  })

  it("#given a quoted whitespace-split key #when scanned #then it is a split_credential_assignment", () => {
    // given
    const text = '"p a s s w o r d" : "hunter2Abrx9"'

    // when
    const matches = scanSecretLikeMaterial(text)

    // then
    expect(matches.map((match) => match.class)).toEqual(["split_credential_assignment"])
    expect(redactSecretLikeMaterial(text)).toBe('"p a s s w o r d" : "***"')
  })

  const notSecrets = [
    '"password": "${VAR}"',
    '"password": ""',
    "'token': '$TOKEN'",
    '"api_key": "<your-key>"',
    '"password": null',
    '"secret": "changeme"',
    '"token": "{{ secrets.TOKEN }}"',
  ]
  for (const text of notSecrets) {
    it(`#given ${JSON.stringify(text)} #when scanned #then it is not secret-like`, () => {
      expect(containsSecretLikeMaterial(text)).toBe(false)
    })
  }
})
