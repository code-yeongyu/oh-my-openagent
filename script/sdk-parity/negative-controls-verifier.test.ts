import { describe, expect, test } from "bun:test"
import { headRefusal, stopAtWrongHead } from "./head-check"

import { candidateDigest, gateReport, renderReport } from "./gate"
import { EARLIER, HEAD, input } from "./gate-fixture"
import { verifyReview } from "./verify-review"

// Negative controls of design 7.4 and 7.6 for the candidate tier's verifier (amendment 3, review 6061267823 H4): the
// candidates' digest at the pull request's own head, the author's body line and a CLEAR verdict carrying that digest.

describe("negative controls: the candidate verifier (7.4, 7.6, review 6061267823 H4)", () => {
  const body = "SDK-Parity-Unchanged: yes\n"
  const output = renderReport(gateReport(input({ changedFiles: ["packages/omo-native/bin/lib/thread.js"], body })))
  const digest = candidateDigest(HEAD, ["threads.send"])
  const clear = (lines: string) => `Verdict: CLEAR at ${HEAD}\n${lines}`

  test("#given a candidate and a CLEAR without the reviewed line #then the verifier withholds", () => {
    expect(verifyReview(output, body, clear(""))).toEqual({
      decision: "withheld",
      reason: `the verdict lacks SDK-Parity-Reviewed; the check printed 1 candidate(s), digest ${digest}`,
    })
  })

  test("#given the same change with the matching line at that head #then the verifier accepts", () => {
    expect(verifyReview(output, body, clear(`SDK-Parity-Reviewed: ${digest}\n`)).decision).toBe("accepted")
  })

  test("#given a digest the check did not print #then the verifier withholds", () => {
    const other = candidateDigest(HEAD, ["threads.close"])
    expect(verifyReview(output, body, clear(`SDK-Parity-Reviewed: ${other}\n`))).toEqual({
      decision: "withheld",
      reason: `the verdict carries ${other}, a digest the check did not print at ${HEAD.slice(0, 10)} (${digest})`,
    })
  })

  test("#given a verdict given at an earlier head #then the verifier withholds", () => {
    const earlier = candidateDigest(EARLIER, ["threads.send"])
    expect(verifyReview(output, body, `Verdict: CLEAR at ${EARLIER}\nSDK-Parity-Reviewed: ${earlier}\n`)).toEqual({
      decision: "withheld",
      reason: `the verdict was not given at ${HEAD} (it names ${EARLIER})`,
    })
  })

  test("#given equal outcomes and no verdict line at all #then the verifier withholds; with no candidate it accepts", () => {
    expect(verifyReview(output, body, "").decision).toBe("withheld")
    expect(verifyReview(renderReport(gateReport(input())), "", "").decision).toBe("accepted")
  })

  test("#given a FIX_FIRST carrying the right line, or a body without the author's line #then the verifier withholds", () => {
    expect(verifyReview(output, body, `FIX_FIRST at ${HEAD}\nSDK-Parity-Reviewed: ${digest}\n`)).toEqual({
      decision: "withheld",
      reason: "the verdict is not a CLEAR",
    })
    expect(verifyReview(output, "", clear(`SDK-Parity-Reviewed: ${digest}\n`))).toEqual({
      decision: "withheld",
      reason: "the pull request body lacks the author's SDK-Parity-Unchanged: yes",
    })
  })

  test("#given a checkout that is not the pull request head #then the gate stops before comparing", () => {
    expect(headRefusal("a".repeat(40), "0".repeat(40))).toContain(
      `not the pull request head ${"0".repeat(40)}; check out the head itself`,
    )
    expect(headRefusal("a".repeat(40), "a".repeat(40))).toBeUndefined()
    expect(headRefusal("a".repeat(40), undefined)).toBeUndefined()
  })

  test("#given a refused head #when the gate's entry checks it #then it writes the refusal and exits 1 before comparing", () => {
    const written: string[] = []
    const exits: number[] = []
    const stopped = new Error("exited")
    const io = {
      write: (text: string) => written.push(text),
      exit: (code: number): never => {
        exits.push(code)
        throw stopped
      },
    }
    expect(() => stopAtWrongHead("a".repeat(40), "0".repeat(40), io)).toThrow(stopped)
    expect(exits).toEqual([1])
    expect(written).toEqual([headRefusal("a".repeat(40), "0".repeat(40)) ?? ""])
    stopAtWrongHead("a".repeat(40), "a".repeat(40), io)
    expect(exits).toEqual([1])
  })
})

// Three classes in the review tool (security review of the merge of #15208): declared scenarios, declared rows, the rest.
// A row changed on purpose is never covered by the author's Unchanged line, and the body's rows equal the printed ones.
describe("negative controls: the verifier's cleared rows", () => {
  const { unresolved: open } = input().head
  const head = { ...input().head, unresolved: open.filter((entry) => entry.id !== "threads.locate") }
  const rowBody = "SDK-Parity-Row-Cleared: threads.locate\n"
  const output = renderReport(gateReport(input({ head, body: rowBody })))
  const digest = candidateDigest(HEAD, ["threads.locate#row-cleared"])
  const verdict = `Verdict: CLEAR at ${HEAD}\nSDK-Parity-Reviewed: ${digest}\n`

  test("#given only a declared row printed #when the body also carries Unchanged #then withheld; without it accepted", () => {
    expect(verifyReview(output, `SDK-Parity-Unchanged: yes\n${rowBody}`, verdict)).toEqual({
      decision: "withheld",
      reason: "the body carries SDK-Parity-Unchanged: yes, but it covers no candidate",
    })
    expect(verifyReview(output, rowBody, verdict).decision).toBe("accepted")
  })

  test("#given a row added to or removed from the body after the review #then the verifier withholds", () => {
    expect(verifyReview(output, `${rowBody}SDK-Parity-Row-Cleared: threads.close\n`, verdict).decision).toBe("withheld")
    expect(verifyReview(output, "", verdict)).toEqual({
      decision: "withheld",
      reason: "the body names no row cleared, the check printed threads.locate",
    })
  })
})
