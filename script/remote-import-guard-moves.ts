import { offenderGrowth } from "./remote-import-guard-adapter"
import moves from "./remote-import-guard-account-moves.json"
import { type GitReader, gitTrees, type Trees } from "./remote-import-guard-git-trees"
import { blankModuleSpecifiers, specifierIdentity } from "./remote-import-guard-move-identity"
import { ADAPTER_RULES } from "./remote-import-guard-rules"

// A layer whose code moved keeps its offenders, file by file (#14364, the LEAD's ruling on review 6065350035 and the
// design lane's on the next round). The moved files are git's own renames at the recorded move commits, an ordered list
// pinned by full sha and committed as data (remote-import-guard-account-moves.json; a later commit records a file that
// joined the layer after the first move, the LEAD's ruling on #14998 r3). The gate fails when a commit is absent, git
// disagrees with its pairs, or a commit does not descend from the one recorded before it.
// A base row naming a layer a moved file left admits the layer it moved to ONLY while every new file of that layer that a
// move could have produced is one of those moves, equal to its source with module specifiers blanked, each changed
// specifier naming the same module (remote-import-guard-move-identity.ts), at its move commit or between the merge base
// and HEAD (movedIdentity). A file present at the ledger's last move must be a recorded move. A file the layer gains after
// the last move is a later commit's addition (A1b's account calls) unless git reports it as a rename from a layer a move
// left: that is a move the ledger does not record, and it fails until the ledger records it (review of 7ec85ea539, H4).
// Any other new file fails, except a test or a non-code file that no non-test source file imports by any edge form: one
// no adapter can reach.

export type MoveCommit = { readonly commit: string; readonly pairs: Readonly<Record<string, string>> }
/** The recorded moves, oldest first. */
export type MoveSet = { readonly moves: readonly MoveCommit[] }
// The JSON's inferred element type differs per entry (each pairs object has its own keys); rebuild each pairs record
// from its string entries so the committed data is read as the MoveSet it records.
export const ACCOUNT_CORE_MOVES: MoveSet = {
  moves: moves.moves.map(({ commit, pairs }) => ({
    commit,
    pairs: Object.fromEntries(
      Object.entries(pairs).flatMap(([from, to]: [string, unknown]) => (typeof to === "string" ? [[from, to]] : [])),
    ),
  })),
}

/** Every recorded pair, from its source to where it moved. */
export const movedPairs = (set: MoveSet): Readonly<Record<string, string>> =>
  Object.fromEntries(set.moves.flatMap((move) => Object.entries(move.pairs)))

/** The recorded move commits, short, in order: how a report names them. */
export const movedBy = (set: MoveSet): string => set.moves.map((move) => move.commit.slice(0, 10)).join(", ")

const CODE = /\.[cm]?[jt]sx?$/
const lines = (text: string | undefined): string[] => (text ?? "").split("\n").filter(Boolean)

/** The trees for the moved-file check, prefetching every manifest, both ends of every pair and the moved-to layers. */
export function moveTrees(git: GitReader, base: string, repoRoot: string, set: MoveSet = ACCOUNT_CORE_MOVES): Trees {
  const layers = [...new Set(Object.values(movedLayerRenames(set)))]
  const pairs = movedPairs(set)
  const ends = [...Object.keys(pairs), ...Object.values(pairs)]
  return gitTrees(git, base, repoRoot, (files) => [
    ...ends,
    ...[...files].filter((file) => file.endsWith("package.json") || layers.some((layer) => file.startsWith(layer))),
  ])
}

/** Each recorded commit's pairs against every rename git reports there, in order; an absent commit fails. */
export function moveListProblems(set: MoveSet, git: GitReader): string[] {
  return set.moves.flatMap((move, index) => {
    const previous = set.moves[index - 1]
    const problems = moveCommitProblems(move, git)
    if (problems.length > 0) return problems
    // A recorded move must be in this tree's history (the LEAD's read on #14998): a commit merely present in the object
    // store, from another branch or a fetched PR, never admits a file across layers.
    if (git(["merge-base", "--is-ancestor", move.commit, "HEAD"]) === undefined)
      return [`the move commit ${move.commit} is not an ancestor of HEAD, so this history never made that move`]
    if (previous === undefined) return []
    return git(["merge-base", "--is-ancestor", previous.commit, move.commit]) === undefined
      ? [`the move commit ${move.commit} does not descend from the move recorded before it, ${previous.commit}`]
      : []
  })
}

function moveCommitProblems(set: MoveCommit, git: GitReader): string[] {
  const commit = set.commit
  if (git(["cat-file", "-e", `${commit}^{commit}`]) === undefined) {
    return [
      `the move commit ${commit} is not in this checkout: fetch it (git fetch origin ${commit}) or check out with full history`,
    ]
  }
  const fromGit = Object.fromEntries(
    lines(git(["diff", "--name-status", "-M", `${commit}^`, commit]))
      .map((line) => line.split("\t"))
      .filter(([status]) => status?.startsWith("R") === true)
      .map(([, from, to]) => [from, to]),
  )
  return [...new Set([...Object.keys(fromGit), ...Object.keys(set.pairs)])]
    .filter((from) => fromGit[from] !== set.pairs[from])
    .toSorted()
    .map(
      (from) =>
        `moved-file list and git disagree on ${from}: list ${set.pairs[from] ?? "(none)"}, git ${fromGit[from] ?? "(none)"}`,
    )
}

const layerOf = (file: string): string | undefined => ADAPTER_RULES.forbidden.find((layer) => file.startsWith(layer))

export function movedLayerRenames(set: MoveSet): Readonly<Record<string, string>> {
  const renames: Record<string, string> = {}
  for (const [from, to] of Object.entries(movedPairs(set))) {
    const before = layerOf(from)
    const after = layerOf(to)
    if (before !== undefined && after !== undefined && before !== after) renames[before] = after
  }
  return renames
}

export type MovedFileReport = {
  readonly problems: readonly string[]
  /** Changed specifiers admitted through a checked one-hop pure re-export. */
  readonly hops: readonly string[]
  /** New, unmoved files of the layer that pass because they are tests or non-code and nothing reachable imports them. */
  readonly exempt: readonly string[]
}

type Identity = { readonly problems: readonly string[]; readonly hops: readonly string[] }
type MovedEnds = { readonly from: string; readonly file: string; readonly before: string; readonly after: string }

// One witness that a moved file is its source: `from` at `before` equals `file` at `after` apart from specifiers that
// name the same module. A moved file passes on either witness: at its move commit (a later commit's edit is ordinary,
// the train's ruling on #14998 over #15631), or between the merge base and HEAD (a move commit's change undone later,
// as 261f2b0b0c undid the first move's merged shim import in creator-handoff.ts). An edit made in a move commit and
// kept to HEAD fails both.
function movedIdentity(
  trees: Trees,
  pairs: Readonly<Record<string, string>>,
  ends: MovedEnds,
  beforeName: string,
  afterName: string,
): Identity {
  const { from, file } = ends
  const before = trees.read(ends.before, from)
  const after = trees.read(ends.after, file) ?? ""
  if (before === undefined)
    return { problems: [`${file} is listed as moved from ${from}, which ${beforeName} does not have`], hops: [] }
  if (blankModuleSpecifiers(before) !== blankModuleSpecifiers(after))
    return { problems: [`${file} differs from ${from} beyond its module specifiers at ${afterName}`], hops: [] }
  return specifierIdentity(from, file, before, after, {
    resolveBase: trees.resolver(ends.before),
    resolveHead: trees.resolver(ends.after),
    readBase: (path) => trees.read(ends.before, path),
    pairs,
  })
}

export function movedFileReport(set: MoveSet, trees: Trees): MovedFileReport {
  const pairs = movedPairs(set)
  const origin = new Map(
    set.moves.flatMap((move) => Object.entries(move.pairs).map(([from, to]) => [to, { from, commit: move.commit }])),
  )
  const problems: string[] = []
  const hops: string[] = []
  const exempt: string[] = []
  // A file the layer gains after the last recorded move is an ordinary later commit's (A1b's account calls), as a later
  // edit of a moved file is, unless git reports it as renamed from a layer a move left since that move.
  const lastMove = set.moves.at(-1)?.commit
  const leftLayers = Object.keys(movedLayerRenames(set))
  for (const layer of new Set(Object.values(movedLayerRenames(set)))) {
    const atLastMove = new Set(lastMove === undefined ? [] : trees.list(lastMove, layer))
    for (const file of trees.list("HEAD", layer)) {
      if (trees.read(trees.base, file) !== undefined) continue
      const moved = origin.get(file)
      if (moved === undefined && lastMove !== undefined && !atLastMove.has(file)) {
        const source = trees.renameSources(lastMove, "HEAD", [...leftLayers, layer]).get(file)
        if (source !== undefined && leftLayers.some((left) => source.startsWith(left)))
          problems.push(
            `${file} is renamed from ${source} after the last recorded move ${lastMove.slice(0, 10)}, and the move ledger does not record it`,
          )
        continue
      }
      if (moved === undefined) {
        const reachable = (CODE.test(file) && !ADAPTER_RULES.testFile(file)) || trees.isImported(file)
        if (reachable) problems.push(`${file} is new in ${layer} and is not one of the files moved by ${movedBy(set)}`)
        else exempt.push(file)
        continue
      }
      const { from, commit } = moved
      const short = commit.slice(0, 10)
      const atMove = movedIdentity(
        trees,
        pairs,
        { from, file, before: `${commit}^`, after: commit },
        `${short}^`,
        short,
      )
      const judged =
        atMove.problems.length === 0
          ? atMove
          : movedIdentity(trees, pairs, { from, file, before: trees.base, after: "HEAD" }, "the merge base", "HEAD")
      const identity = judged.problems.length === 0 ? judged : atMove
      problems.push(...identity.problems)
      hops.push(...identity.hops)
    }
  }
  const missing = trees.missing()
  return missing.length > 0 ? { problems: [...missing, ...problems], hops, exempt } : { problems, hops, exempt }
}

/**
 * The offender record against the merge base's (both homes: gate-cli and base-probe). The move admission is used only
 * where a row needs it, and then the moved layer must hold nothing but its moved files.
 */
export function offenderBaseGrowth(
  base: Parameters<typeof offenderGrowth>[0],
  head: Parameters<typeof offenderGrowth>[1],
  trees: Trees,
): string[] {
  const growth = offenderGrowth(base, head, movedLayerRenames(ACCOUNT_CORE_MOVES))
  const admittedByMove = offenderGrowth(base, head).length > growth.length
  return admittedByMove ? [...growth, ...movedFileReport(ACCOUNT_CORE_MOVES, trees).problems] : growth
}
