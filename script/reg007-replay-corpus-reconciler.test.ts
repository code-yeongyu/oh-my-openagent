/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import { readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { createCorpusRepo } from "./fixtures/reg007-corpus-helpers"
import { bundle, fragment } from "./fixtures/release-reconciler"
import { POSIX_WORKFLOW_ONLY } from "./fixtures/workflow-shell"

const WORKFLOW_DIR = new URL("../.github/workflows/", import.meta.url)

describe.skipIf(POSIX_WORKFLOW_ONLY)(
  "REG-007 real git-repo replay corpus: occurrences 9-13 and structural risks (#17615)",
  () => {
    test("#occ9 (#17319, v5.1.73) Risks 2 & 3: single cursor GraphQL inventory (no REST /pulls) + view-skew converges to stale=true instead of crashing", () => {
      const f = createCorpusRepo("5.1.160")
      f.add(901)
      f.cut("5.1.161")
      f.sync(f.start)

      const init = f.wake(["v5.1.161"])
      init.step("generate")
      expect(f.restCalls()).toBe("")

      const skewTag = f.wake(["v5.1.161", "v5.1.999"])
      skewTag.step("generate")
      expect(skewTag.flags()).toContain("stale=true")

      const prFakeHead = {
        number: 13849,
        title: "release: v5.1.161",
        body: "Automated release-state PR for v5.1.161.",
        auto_merge: {},
        head: { repo: { full_name: "owner/repo" }, ref: "release/v5.1.161-source-state", sha: "a".repeat(40) },
      }
      const skewPr = f.wake(["v5.1.161"], [prFakeHead])
      skewPr.step("generate")
      expect(skewPr.flags()).toContain("stale=true")
    })

    test("#occ10a (#17328 opening, v5.1.166) Risk 5: mergeable=UNKNOWN, clean status, not-in-correct-state, and transient 502 observe errors recover cleanly", async () => {
      const f = createCorpusRepo("5.1.165")
      f.add(1001)
      f.cut("5.1.166")
      f.sync(f.start)
      const init = f.wake(["v5.1.166"])
      init.step("generate")
      init.step("verify")
      await f.runWriteFast(init)
      const pr = f.open("v5.1.166", 17326)

      f.put("input", "updated")
      f.put(bundle, "bundle updated 5.1.165\n")
      f.commit("bundle input updated")
      f.sync(f.start)

      const wake = f.wake(["v5.1.166"], [pr])
      wake.step("generate")
      wake.step("verify")
      f.setFaults({
        staleHeadSha: pr.head.sha,
        observeErrorSequence: ["HTTP 502 Bad Gateway"],
        mergeableSequence: ["UNKNOWN", "MERGEABLE"],
        mergeErrorSequence: [
          "GraphQL: Pull request is in clean status (enablePullRequestAutoMerge)",
          "GraphQL: Pull request is not in the correct state to enable auto-merge (enablePullRequestAutoMerge)",
        ],
      })
      await f.runWriteFast(wake, [1, 1, 1, 1, 1])

      const head = f.open("v5.1.166").head.sha
      expect(wake.calls()).toContain(`pr merge 17326 --merge --auto --match-head-commit ${head}`)
      expect(wake.flags()).not.toContain("stale=true")
    })

    test("#occ10b (#17328 dup cut, v5.1.170 on v5.1.169) Risk 8: unpublished abandoned tag does not block admission; published tag blocks; publish.yml serializes cut-to-tag", () => {
      const f = createCorpusRepo("5.1.168")
      const pin = f.add(1010)
      f.cut("5.1.169")
      f.sync(f.start)

      const blocked = f.admitWithEnv(pin, { PUBLISHED_RELEASE_TAGS: "v5.1.168\nv5.1.169" })
      expect(blocked.status).not.toBe(0)
      expect(`${blocked.stdout}${blocked.stderr}`).toContain("v5.1.169")

      const abandonedAllowed = f.admitWithEnv(pin, { PUBLISHED_RELEASE_TAGS: "v5.1.168" })
      expect(abandonedAllowed.status, `${abandonedAllowed.stdout}${abandonedAllowed.stderr}`).toBe(0)

      const publishYml = readFileSync(new URL("publish.yml", WORKFLOW_DIR), "utf8")
      expect(publishYml).toContain("group: publish-cut-to-tag")
      expect(publishYml).toContain("EXCLUDE_RELEASE_TAG=")
    })

    test("#occ11 (#17564, v5.1.172) Risk 1: post-pin unclaimed revert AND pre-pin single-fragment revert retire cleanly without wedging", async () => {
      const f = createCorpusRepo("5.1.171")
      const mergedPrePin = f.addMergedPr(17068)
      f.cut("5.1.172")
      const mergedPostPin = f.addMergedPr(17535)
      f.autoRevertMerge(mergedPostPin, 17545)
      f.autoRevertMerge(mergedPrePin, 17550)
      f.sync(f.start)

      const wake = f.wake(["v5.1.171", "v5.1.172"])
      const genOut = wake.step("generate")
      expect(genOut).toContain("Retiring superseded published cut v5.1.172")
      expect(wake.flags()).toBe("")
    })

    test("#occ12 (#17589, v5.1.175/v5.1.176) Risk 9: published release revert/restore converges AND refresh-release-state.yml has 15-min schedule + origin/dev alert gate + REST dedup", async () => {
      const f = createCorpusRepo("5.1.174")
      f.add(17580)
      const s175 = f.cut("5.1.175")
      f.add(17490)
      f.land(s175)
      const landed175 = f.g("rev-parse", "HEAD")
      f.cut("5.1.176")
      f.g("revert", "-m", "1", "--no-edit", landed175)
      const revSha = f.g("rev-parse", "HEAD")
      f.g("revert", "--no-commit", revSha)
      f.put(fragment(17591), "Restored v5.1.175.\n")
      f.commit("restore v5.1.175")
      f.sync(f.start)

      const wake = f.wake(["v5.1.174", "v5.1.175", "v5.1.176"])
      wake.step("generate")
      wake.step("verify")
      await f.runWriteFast(wake)
      expect(wake.calls()).toContain("pr create --base dev --head release/v5.1.176-source-state")

      const wfText = readFileSync(new URL("refresh-release-state.yml", WORKFLOW_DIR), "utf8")
      expect(wfText).toContain('cron: "*/15 * * * *"')
      expect(wfText).toContain("repos/${GH_REPO}/commits/dev")
      expect(wfText).toContain("repos/${GH_REPO}/issues?state=open&per_page=100")
      expect(wfText).not.toContain("gh issue list --state open --search")
    })

    test("#occ13 (#17615, v5.1.179) Risk 4 & PO amendment: pr create lag/422 recovers idempotently; 2 consecutive non-converging runs on SAME lease go RED (never hide wedge)", async () => {
      const f = createCorpusRepo("5.1.178")
      f.add(17612)
      f.cut("5.1.179")
      f.sync(f.start)

      const wCreate = f.wake(["v5.1.179"])
      wCreate.step("generate")
      wCreate.step("verify")
      f.setFaults({
        createErrorSequence: [
          "No commits between dev and release/v5.1.179-source-state",
          "pull request create failed: GraphQL: A pull request already exists for owner:release/v5.1.179-source-state",
        ],
        forcePrAlreadyExistsNumber: 17613,
      })
      await f.runWriteFast(wCreate, [1, 1, 1])
      const head179 = f.open("v5.1.179").head.sha
      expect(wCreate.calls()).toContain(`pr merge 17613 --merge --auto --match-head-commit ${head179}`)

      f.clearFaults()
      f.put("input", "changed")
      f.put(bundle, "bundle changed 5.1.178\n")
      f.commit("bundle input changed for wedge test")
      f.sync(f.start)

      const pr179 = f.open("v5.1.179", 17613)
      const run1 = f.wake(["v5.1.179"], [pr179])
      run1.step("generate")
      run1.step("verify")
      f.setFaults({ staleHeadSha: pr179.head.sha, staleHeadPolls: "forever" })
      await f.runWriteFast(run1, [1, 1])
      expect(run1.flags()).toContain("stale=true")

      const prAfterPush = f.open("v5.1.179", 17613)
      const run2 = f.wake(["v5.1.179"], [prAfterPush])
      run2.step("generate")
      run2.step("verify")
      f.setFaults({ staleHeadSha: pr179.head.sha, staleHeadPolls: "forever" })
      await expect(f.runWriteFast(run2, [1, 1])).rejects.toThrow(/wedged/i)
      expect(run2.flags()).not.toContain("stale=true")

      const leaseStateRaw = readFileSync(join(f.root, "lease-state.json"), "utf8")
      expect(JSON.parse(leaseStateRaw).consecutiveNonConverging).toBe(2)
    })

    test("PO review fail-closed: corrupted, schema-invalid, or empty lease-state.json on an unconverged lease rejects loudly instead of emitting stale=true", async () => {
      // given a real repo with an open release-state PR whose refreshed head will not converge
      const f = createCorpusRepo("5.1.180")
      f.add(17621)
      f.cut("5.1.181")
      f.sync(f.start)

      const init = f.wake(["v5.1.181"])
      init.step("generate")
      init.step("verify")
      await f.runWriteFast(init)

      f.put("input", "changed-corrupt-lease")
      f.put(bundle, "bundle changed-corrupt-lease 5.1.180\n")
      f.commit("bundle input changed for corrupt lease state test")
      f.sync(f.start)

      const initialHeadSha = f.open("v5.1.181", 17621).head.sha
      const leaseStatePath = join(f.root, "lease-state.json")
      for (const badPayload of ["{corrupt-json", JSON.stringify({ leaseKey: 123 }), ""]) {
        // when lease-state.json exists with invalid content on a non-converging lease
        f.clearFaults()
        f.g("fetch", "-q", "origin")
        rmSync(leaseStatePath, { force: true })
        const pr = f.open("v5.1.181", 17621)
        const wake = f.wake(["v5.1.181"], [pr])
        wake.step("generate")
        wake.step("verify")
        writeFileSync(leaseStatePath, badPayload)
        f.setFaults({ staleHeadSha: initialHeadSha, staleHeadPolls: "forever" })

        // then write rejects loudly and never resets the counter to emit stale=true
        await expect(f.runWriteFast(wake, [1, 1])).rejects.toThrow()
        expect(wake.flags()).not.toContain("stale=true")
      }

      // and generate on a view-skew non-converging lease also rejects loudly on corrupt lease-state.json
      f.clearFaults()
      writeFileSync(leaseStatePath, "{corrupt-generate")
      const skew = f.wake(["v5.1.181", "v5.1.999"])
      expect(() => skew.step("generate")).toThrow(/SyntaxError|JSON/i)
      expect(skew.flags()).not.toContain("stale=true")
    })
  },
)
