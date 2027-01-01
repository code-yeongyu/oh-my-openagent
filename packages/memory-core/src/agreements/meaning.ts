import { endInstant, speakerId, type RowFields } from "./row-fields"
import type { AgreementScope } from "./types"

// Only sentence endings. The # in C# and the + in C++ are part of the name.
function words(value: string) {
  const folded = value.normalize("NFKC").toLowerCase().trim().replace(/\s+/gu, " ")
  return folded.replace(/[.!?。\s]+$/u, "") || folded
}

function areas(subject = "") {
  const names = new Map<string, string>()
  for (const part of subject.split(/[,，]\s*(?:and\s+)?|\s+and\s+/iu)) {
    const key = words(part)
    if (key && !names.has(key)) names.set(key, part.trim())
  }
  return names
}

export function items(subject?: string) {
  return [...areas(subject).keys()].sort()
}

/** Compare meaning only. Stored text and the ids derived from its spelling never use this form. */
export function meaning(row: RowFields, scope?: AgreementScope) {
  return {
    text: words(row.text),
    from: row.from && speakerId(row.from),
    about: items(row.about),
    except: [...new Set(row.except?.map(words))].sort(),
    until: row.until && endInstant(row),
    scope,
  }
}

export function sameItems(a: string[], b: string[]) {
  return a.length === b.length && a.every((item, i) => item === b[i])
}

type Meaning = ReturnType<typeof meaning>

export function sameLimits(a: Meaning, b: Meaning) {
  return a.until === b.until && sameItems(a.except, b.except)
}

export function coverage(a: Meaning, b: Meaning) {
  if (!a.about.length) return b.about.length ? "part" : "same"
  if (!b.about.length) return "wider"
  if (b.about.every((name) => a.about.includes(name))) return a.about.length === b.about.length ? "same" : "part"
  return a.about.every((name) => b.about.includes(name)) ? "wider" : "different"
}

export function satisfies(result: Meaning, statement: Meaning) {
  if (
    result.from !== statement.from ||
    result.text !== statement.text ||
    result.scope !== statement.scope ||
    !sameLimits(result, statement)
  )
    return false
  const reach = coverage(result, statement)
  return reach === "same" || reach === "part"
}

export function touch(a: Meaning, b: Meaning) {
  return a.from === b.from && (a.text === b.text || a.about.some((area) => b.about.includes(area)))
}

const functionWords = new Set(
  (
    "a an the and or but nor so if as of to from for on in into at with without by about between through " +
    "this that these those it its them they their theirs there here such same one ones something anything itself themselves " +
    "is am are was were be been being do does did have has had i me my we us our you your he she his her " +
    "이 그 저 것 거 및 또 그리고 또는 혹은 이나 와 과 하고 에 에서 하지만 그러나 그래서"
  ).split(" "),
)

// Korean particles can attach directly to a demonstrative.
const pointingWord =
  /^(?:[이그저](?:것|거|건|걸|게|런|쪽)|여기|거기|저기)(?:들)?(?:이|가|은|는|을|를|도|만|에|에서|의|와|과|으로|로|까지|부터|처럼|에게|한테|보다|조차|마저|밖에|마다|뿐|나|랑|하고|께|만큼|라도|든지|대로|마냥|요)*$/u

export function meaningfulAgreementWord(word: string) {
  return !functionWords.has(word) && !pointingWord.test(word)
}
