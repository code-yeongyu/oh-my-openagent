import { expect, test } from "bun:test"
import { ENROLLED, hits } from "./sync-rpc-recover.test-support"

const WORDS = [...new Set(ENROLLED.filter((word) => word.length >= 4))]

test("#given unrelated output that holds a phrase word inside a longer token #when the canary scans it #then nothing counts as a leak", () => {
  for (const word of WORDS) {
    expect(hits([`a ${word}ive rebuild`, `loaded skill ${word}-ulw`, `re${word}`, `${word}_id=1`])).toEqual([])
  }
})

test("#given a phrase word standing alone #when the canary scans it #then it is a leak", () => {
  for (const word of WORDS) {
    expect(hits([`unknown word: ${word}.`])).toEqual([word])
    expect(hits([JSON.stringify({ words: [word] })])).toEqual([word])
  }
})

test("#given the phrase joined by spaces or hyphens #when the canary scans it #then it is a leak", () => {
  expect(hits([`typed ${ENROLLED.join(" ")}`])).not.toEqual([])
  expect(hits([`slug ${ENROLLED.join("-")}`])).not.toEqual([])
})
