import { describe, expect, it } from "bun:test"
import { recallDocumentTerms } from "./bm25"
import type { DocumentTermsInput } from "./bm25-index"
import { stemEnglishToken } from "./english-stem"
import type { RecallDocument } from "./provider"

// The version 1 term store depends on both the order of emitted terms and the length used for scoring.
function referenceTerms(document: RecallDocument): DocumentTermsInput {
  const cjk = "\\p{Script=Hangul}\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\u30fc"
  const pattern = new RegExp(`[${cjk}]+|(?:(?![${cjk}])[\\p{L}\\p{M}\\p{N}])+`, "gu")
  const cjkRun = new RegExp(`^[${cjk}]+$`, "u")
  const text = `${document.description}\n${document.body}`.normalize("NFKC").toLowerCase()
  const runs = Array.from(text.matchAll(pattern), ([token]) => {
    const pieces = [token]
    const characters = Array.from(token)
    if (characters.length < 2 || !cjkRun.test(token)) return { pieces, hanCharacters: [] }
    if (characters.length > 2) {
      for (let index = 0; index + 1 < characters.length; index += 1) {
        pieces.push(`${characters[index]}${characters[index + 1]}`)
      }
    }
    return { pieces, hanCharacters: characters.filter((character) => /^\p{Script=Han}$/u.test(character)) }
  })
  const tokens: string[] = []
  let standaloneHanCharacters = 0
  for (const { pieces, hanCharacters } of runs) {
    for (const piece of pieces) tokens.push(piece)
    for (const character of hanCharacters) tokens.push(character)
    standaloneHanCharacters += hanCharacters.length
  }
  return { terms: tokens.map(stemEnglishToken), length: tokens.length - standaloneHanCharacters }
}

describe("recallDocumentTerms", () => {
  it("#given mixed scripts and large notes #when indexed #then terms and length match the original tokenizer", () => {
    // given
    const samples = [
      "",
      "Deploying libraries v2 cafe\u0301 x\u0301y9",
      "키 배포 메모리 데이터베이스",
      "한글배포".normalize("NFD"),
      "鍵 東京 記憶検索 \u{20000}\u{20001}",
      "東京に行く サーバー 韓語와",
      "ＡＢＣ１２３。API키!\u{1f680}test",
    ]
    const bodies = samples.flatMap((left) => samples.map((right) => left + right))
    bodies.push("Deploying checklists 2026 ".repeat(90_000))
    for (const [index, body] of bodies.entries()) {
      const document = { path: "note.md", description: samples[index % samples.length] ?? "", body }

      // when
      const actual = recallDocumentTerms(document)

      // then
      const expected = referenceTerms(document)
      expect(actual.length).toBe(expected.length)
      expect(actual.terms).toEqual(expected.terms)
    }
  })

  it("#given a Latin note #when indexed #then words are not expanded into code point arrays", () => {
    // given
    const document = { path: "note.md", description: "", body: "rollback ".repeat(1_024) }
    const from = Array.from
    let splits = 0
    Array.from = new Proxy(from, {
      apply(target, receiver, args) {
        if (args[0] === "rollback") splits += 1
        return Reflect.apply(target, receiver, args)
      },
    })

    // when
    try {
      const result = recallDocumentTerms(document)

      // then
      expect(result.length).toBe(1_024)
      expect(splits).toBe(0)
    } finally {
      Array.from = from
    }
  })
})
