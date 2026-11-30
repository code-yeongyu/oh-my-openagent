// Pure planning for the pinned-run bisect (#15542). A dev push runs no CI macOS/Windows legs, so a red leg on the
// scheduled pinned run covers every merge since the last run where that leg was green. The bisect re-runs only that leg
// (ci.yml's only_job input) on the midpoint merge of the range until one merge is left.
//
// State lives in the branch a step runs on: dev-bisect/<leg>/<good sha>-<bad sha>, pointing at the merge it tests.

/** ci.yml jobs that run on macOS/Windows runners and can be run alone through the only_job input. */
export const bisectLegs = Object.freeze([
  "test-windows-1",
  "test-windows-2",
  "macos-combined-1",
  "macos-combined-2",
  "senpi-tests-windows",
  "native-binary-parity",
  "codex-compatibility",
])

const sha = /^[0-9a-f]{40}$/
const branchPattern = /^dev-bisect\/([a-z0-9-]+)\/([0-9a-f]{40})-([0-9a-f]{40})$/

/** The ci.yml job a check-run name belongs to ("test-windows-1 (a)" -> "test-windows-1"), or undefined. */
export function legOf(checkRunName) {
  const leg = checkRunName.split(" (", 1)[0]
  return bisectLegs.includes(leg) ? leg : undefined
}

export function bisectBranch(leg, good, bad) {
  if (!bisectLegs.includes(leg)) throw new Error(`not a bisectable leg: ${leg}`)
  if (!sha.test(good) || !sha.test(bad)) throw new Error("good and bad must be 40-hex commit shas")
  return `dev-bisect/${leg}/${good}-${bad}`
}

/** {leg, good, bad} from a bisect step's branch, or undefined for any other branch. */
export function parseBisectBranch(branch) {
  const match = branchPattern.exec(branch)
  if (match === null || !bisectLegs.includes(match[1])) return undefined
  return { leg: match[1], good: match[2], bad: match[3] }
}

/**
 * The next step for one leg. `merges` lists dev's first-parent commits after `good` up to and including `bad`, oldest
 * first (git rev-list --first-parent --reverse good..bad). One merge left names it; otherwise the midpoint is tested.
 */
export function planStep(leg, good, bad, merges) {
  if (merges.length === 0 || merges.at(-1) !== bad) throw new Error(`the merge list must end at the red commit ${bad}`)
  if (merges.length === 1) return { kind: "culprit", sha: bad }
  const mid = merges[Math.floor((merges.length - 1) / 2)]
  return { kind: "test", mid, branch: bisectBranch(leg, good, bad) }
}

/** The range left after a step's run at `mid` ended `outcome` ("success" or "failure"). */
export function narrow({ good, bad }, mid, outcome) {
  if (outcome === "success") return { good: mid, bad }
  if (outcome === "failure") return { good, bad: mid }
  throw new Error(`a bisect step needs a success or failure outcome, received ${outcome}`)
}
