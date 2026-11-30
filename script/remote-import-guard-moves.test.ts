import { describe, expect, test } from "bun:test"

import type { GitReader, Trees } from "./remote-import-guard-git-trees"
import {
  ACCOUNT_CORE_MOVES,
  type MoveSet,
  movedFileReport,
  movedPairs,
  moveListProblems,
  moveTrees,
} from "./remote-import-guard-moves"
import { probeBase, repoGit } from "./sdk-parity/base-probe"
import { REPO_ROOT } from "./sdk-parity/registry"

// Architecture contract (#14364, the LEAD's ruling on review 6065350035 and the design lane's on the next round): a moved
// layer admits its old offenders only for git's own renames at the recorded move commits (an ordered list, each checked
// against git; the LEAD's ruling on #14998 r3), each unchanged at its move commit apart from module specifiers that still
// name the same module; any other new file reachable from source fails.

const reader: GitReader = (args) => {
  try {
    return repoGit(args)
  } catch {
    return undefined
  }
}
const commits = ACCOUNT_CORE_MOVES.moves.map((move) => move.commit)
const absent = commits.filter((commit) => reader(["cat-file", "-e", `${commit}^{commit}`]) === undefined)
const commitPresent = absent.length === 0
const unverified = (reason: string): string => ` [UNVERIFIED in this shard: ${reason}]`

describe("the committed move list", () => {
  test.skipIf(!commitPresent)(
    `#given the recorded move commits #then each list is exactly every rename git reports there, in order${commitPresent ? "" : unverified(`move commit absent; git fetch origin ${absent.join(" ")}`)}`,
    () => {
      expect(moveListProblems(ACCOUNT_CORE_MOVES, reader)).toEqual([])
    },
  )

  test("#given a checkout without the move commits #then each is a problem naming the fetch, never a pass", () => {
    expect(moveListProblems(ACCOUNT_CORE_MOVES, () => undefined)).toEqual(
      commits.map(
        (commit) =>
          `the move commit ${commit} is not in this checkout: fetch it (git fetch origin ${commit}) or check out with full history`,
      ),
    )
  })

  test("#given a list widened by one pair git does not report #then it fails", () => {
    const git: GitReader = (args) =>
      args[0] === "cat-file"
        ? ""
        : "R100\tpackages/omo-opencode/src/cli/service-auth/a.ts\tpackages/account-core/src/a.ts\n"
    const widened: MoveSet = {
      moves: [
        {
          commit: "a".repeat(40),
          pairs: {
            "packages/omo-opencode/src/cli/service-auth/a.ts": "packages/account-core/src/a.ts",
            "x/y.ts": "packages/account-core/src/y.ts",
          },
        },
      ],
    }
    expect(moveListProblems(widened, git)).toEqual([
      "moved-file list and git disagree on x/y.ts: list packages/account-core/src/y.ts, git (none)",
    ])
  })
  // The ordered list (#14998 r3): a later recorded commit is checked like the first, and must descend from it.
  // merge-base answers "" for an ancestor and undefined otherwise, as repoGit does when git exits non-zero.
  const renameAt =
    (renames: Readonly<Record<string, string>>, ancestry = true, offHead: string | undefined = undefined): GitReader =>
    (args) => {
      if (args[0] === "cat-file") return ""
      if (args[0] === "merge-base" && args[3] === "HEAD") return args[2] === offHead ? undefined : ""
      if (args[0] === "merge-base") return ancestry ? "" : undefined
      return (renames[args.at(-1) ?? ""] ?? "") + "\n"
    }
  const first = "a".repeat(40)
  const second = "b".repeat(40)
  const live = "packages/omo-opencode/src/cli/service-auth/live-device.ts"
  const liveTo = "packages/account-core/src/live-device.ts"
  const recorded = (extra: Readonly<Record<string, string>> = {}): MoveSet => ({
    moves: [
      { commit: first, pairs: { "packages/omo-opencode/src/cli/service-auth/a.ts": "packages/account-core/src/a.ts" } },
      { commit: second, pairs: { [live]: liveTo, ...extra } },
    ],
  })
  const gitAt = renameAt({
    [first]: "R100\tpackages/omo-opencode/src/cli/service-auth/a.ts\tpackages/account-core/src/a.ts",
    [second]: `R100\t${live}\t${liveTo}`,
  })

  test("#given a second recorded move that is git's own rename #then the list holds", () => {
    expect(moveListProblems(recorded(), gitAt)).toEqual([])
  })

  test("#given a second recorded move that claims a pair git does not report there #then it fails", () => {
    expect(moveListProblems(recorded({ "x/z.ts": "packages/account-core/src/z.ts" }), gitAt)).toEqual([
      "moved-file list and git disagree on x/z.ts: list packages/account-core/src/z.ts, git (none)",
    ])
  })

  test("#given a recorded move commit that is not an ancestor of HEAD #then it is refused", () => {
    const offHead = renameAt(
      {
        [first]: "R100\tpackages/omo-opencode/src/cli/service-auth/a.ts\tpackages/account-core/src/a.ts",
        [second]: `R100\t${live}\t${liveTo}`,
      },
      true,
      second,
    )
    expect(moveListProblems(recorded(), offHead)).toEqual([
      `the move commit ${second} is not an ancestor of HEAD, so this history never made that move`,
    ])
  })

  test("#given a second recorded move that does not descend from the first #then it fails", () => {
    const unordered = renameAt(
      {
        [first]: "R100\tpackages/omo-opencode/src/cli/service-auth/a.ts\tpackages/account-core/src/a.ts",
        [second]: `R100\t${live}\t${liveTo}`,
      },
      false,
    )
    expect(moveListProblems(recorded(), unordered)).toEqual([
      `the move commit ${second} does not descend from the move recorded before it, ${first}`,
    ])
  })
})

describe("movedFileReport", () => {
  const from = "packages/omo-opencode/src/cli/service-auth/a.ts"
  const to = "packages/account-core/src/a.ts"
  const later = "packages/omo-opencode/src/cli/service-auth/b.ts"
  const laterTo = "packages/account-core/src/b.ts"
  const set: MoveSet = {
    moves: [
      { commit: "c".repeat(40), pairs: { [from]: to } },
      { commit: "e".repeat(40), pairs: { [later]: laterTo } },
    ],
  }
  const original = 'import { x } from "../x"\nexport const a = x\n'
  // `before` is the merge base and every move commit's parent, `after` every move commit, `head` the tree at HEAD.
  const trees = (
    before: Readonly<Record<string, string>>,
    after: Readonly<Record<string, string>>,
    imported: readonly string[] = [],
    head: Readonly<Record<string, string>> = after,
    renamed: ReadonlyMap<string, string> = new Map(),
  ): Trees => ({
    base: "BASE",
    read: (at, path) => (at === "BASE" || at.endsWith("^") ? before : at === "HEAD" ? head : after)[path],
    list: (at, directory) =>
      Object.keys(at === "BASE" || at.endsWith("^") ? before : at === "HEAD" ? head : after).filter((file) =>
        file.startsWith(directory),
      ),
    resolver: () => () => "packages/x.ts",
    isImported: (file) => imported.includes(file),
    renameSources: () => renamed,
    missing: () => [],
  })

  test("#given a moved file whose only change is a specifier naming the same module #then nothing is reported", () => {
    const report = movedFileReport(set, trees({ [from]: original }, { [to]: original.replace("../x", "../../x") }))
    expect(report).toEqual({ problems: [], hops: [], exempt: [] })
  })

  test("#given a moved file with one statement changed #then it is named", () => {
    const report = movedFileReport(set, trees({ [from]: original }, { [to]: original.replace("= x", "= x + 1") }))
    expect(report.problems).toEqual([`${to} differs from ${from} beyond its module specifiers at cccccccccc`])
  })

  // A move commit's change that a later commit undid (261f2b0b0c on creator-handoff.ts): the file is its source again.
  test("#given a moved file changed in its move commit and restored by HEAD #then it passes between the merge base and HEAD", () => {
    const changed = { [to]: original.replace("= x", "= x + 1") }
    expect(movedFileReport(set, trees({ [from]: original }, changed, [], { [to]: original })).problems).toEqual([])
  })

  // #15631 edited files the move had already moved: a later commit's edit is an ordinary change, never judged as the move.
  test("#given a moved file a later ordinary commit edited #then the move is judged at its move commit and passes", () => {
    const edited = { [to]: original.replace("= x", "= x + 1") }
    expect(movedFileReport(set, trees({ [from]: original }, { [to]: original }, [], edited))).toEqual({
      problems: [],
      hops: [],
      exempt: [],
    })
  })

  test("#given an extra, unmoved code file in the moved-to layer #then it fails (negative control)", () => {
    const extra = "packages/account-core/src/extra.ts"
    const report = movedFileReport(set, trees({ [from]: original }, { [to]: original, [extra]: "export {}\n" }))
    expect(report.problems).toEqual([
      `${extra} is new in packages/account-core/src/ and is not one of the files moved by cccccccccc, eeeeeeeeee`,
    ])
  })

  // A1b (#14996) adds the account calls to the layer after the last move: an ordinary later commit, never judged a move.
  test("#given a code file the layer gains after the last recorded move #then it is an ordinary later addition and passes", () => {
    const added = "packages/account-core/src/calls/show.ts"
    const head = { [to]: original, [added]: "export const show = 1\n" }
    expect(movedFileReport(set, trees({ [from]: original }, { [to]: original }, [added], head))).toEqual({
      problems: [],
      hops: [],
      exempt: [],
    })
  })

  // H4 of the review at 7ec85ea539: a git mv out of a layer a move left, made after the last recorded move (edited or not),
  // is a move the ledger does not record; it never passes as a later addition.
  test.each([
    ["unchanged", original],
    ["edited", original.replace("= x", "= x + 1")],
  ])(
    "#given a file git reports as renamed from the old layer after the last recorded move (%s) #then it is refused",
    (_how, text) => {
      const stray = "packages/omo-opencode/src/cli/service-auth/c.ts"
      const strayTo = "packages/account-core/src/c.ts"
      const head = { [to]: original, [strayTo]: text }
      const report = movedFileReport(
        set,
        trees({ [from]: original, [stray]: original }, { [to]: original }, [], head, new Map([[strayTo, stray]])),
      )
      expect(report.problems).toEqual([
        `${strayTo} is renamed from ${stray} after the last recorded move eeeeeeeeee, and the move ledger does not record it`,
      ])
    },
  )

  test("#given a file renamed into the layer from outside every moved-from layer after the last move #then it is a later addition and passes", () => {
    const outside = "packages/utils/src/c.ts"
    const strayTo = "packages/account-core/src/c.ts"
    const head = { [to]: original, [strayTo]: original }
    const report = movedFileReport(
      set,
      trees({ [from]: original }, { [to]: original }, [], head, new Map([[strayTo, outside]])),
    )
    expect(report.problems).toEqual([])
  })

  // The boundary is the ledger's LAST recorded move, read per commit: a file the layer had at the second move but not at
  // the first is judged as a move (and fails unrecorded); one that only appears after the second is a later commit's.
  test("#given a file present at the ledger's last move but not its first #then it is judged; one first present after the last move is not", () => {
    const between = "packages/account-core/src/between.ts"
    const after = "packages/account-core/src/after.ts"
    const atFirst = { [to]: original }
    const atLast = { [to]: original, [laterTo]: original, [between]: "export const b = 1\n" }
    const head = { ...atLast, [after]: "export const a = 1\n" }
    const base = { [from]: original, [later]: original }
    const treeAt = (at: string): Readonly<Record<string, string>> =>
      at === "BASE" || at === `${"c".repeat(40)}^`
        ? base
        : at === "c".repeat(40)
          ? atFirst
          : at === `${"e".repeat(40)}^`
            ? { ...base, ...atFirst }
            : at === "e".repeat(40)
              ? atLast
              : head
    const perCommit: Trees = {
      base: "BASE",
      read: (at, path) => treeAt(at)[path],
      list: (at, directory) => Object.keys(treeAt(at)).filter((file) => file.startsWith(directory)),
      resolver: () => () => "packages/x.ts",
      isImported: () => false,
      renameSources: () => new Map(),
      missing: () => [],
    }
    expect(movedFileReport(set, perCommit).problems).toEqual([
      `${between} is new in packages/account-core/src/ and is not one of the files moved by cccccccccc, eeeeeeeeee`,
    ])
  })

  test("#given a new file named like a test that source code imports #then it is judged and fails (negative control)", () => {
    const helper = "packages/account-core/src/helper.test.ts"
    const report = movedFileReport(set, trees({ [from]: original }, { [to]: original, [helper]: "" }, [helper]))
    expect(report.problems).toEqual([
      `${helper} is new in packages/account-core/src/ and is not one of the files moved by cccccccccc, eeeeeeeeee`,
    ])
  })

  test("#given a file of the second recorded move with one statement changed #then it is refused (negative control)", () => {
    const base = { [from]: original, [later]: original }
    const report = movedFileReport(set, trees(base, { [to]: original, [laterTo]: original.replace("= x", "= x + 1") }))
    expect(report.problems).toEqual([`${laterTo} differs from ${later} beyond its module specifiers at eeeeeeeeee`])
  })

  test("#given both recorded moves unchanged apart from specifiers #then nothing is reported", () => {
    const base = { [from]: original, [later]: original }
    const report = movedFileReport(set, trees(base, { [to]: original, [laterTo]: original }))
    expect(report).toEqual({ problems: [], hops: [], exempt: [] })
  })

  test("#given a new test file nothing imports #then it is exempt and listed", () => {
    const own = "packages/account-core/src/own.test.ts"
    expect(movedFileReport(set, trees({ [from]: original }, { [to]: original, [own]: "" })).exempt).toEqual([own])
  })
})

const BASE = probeBase(repoGit)
const moveIsNew =
  BASE.readable &&
  reader(["cat-file", "-e", `${BASE.base}:${Object.values(movedPairs(ACCOUNT_CORE_MOVES))[0]}`]) === undefined
describe("the account core move on this repository (runs while the merge base predates the move)", () => {
  test.skipIf(!moveIsNew)(
    `#given the merge base #then every moved file passes, and the re-export hops and the exempt file are exactly as recorded${moveIsNew ? "" : unverified(BASE.readable ? "the move is already in the merge base" : BASE.reason)}`,
    () => {
      const report = movedFileReport(ACCOUNT_CORE_MOVES, moveTrees(reader, BASE.readable ? BASE.base : "", REPO_ROOT))
      const helper = "packages/account-core/src/keychain-helper"
      const hop = (file: string, shim: string): string =>
        `${helper}/${file}: "../../../shared/${shim}" -> "@oh-my-opencode/utils/runtime" through packages/omo-opencode/src/shared/${shim}.ts`
      expect(report).toEqual({
        problems: [],
        hops: [
          hop("client.ts", "bun-spawn-shim"),
          hop("creator-handoff.ts", "bun-file-shim"),
          hop("creator-handoff.ts", "bun-spawn-shim"),
          hop("owner-marker.ts", "bun-spawn-shim"),
          hop("signature.ts", "bun-spawn-shim"),
        ],
        exempt: ["packages/account-core/src/non-disclosure.test.ts"],
      })
    },
  )
})
