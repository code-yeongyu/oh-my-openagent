import { createHash } from "node:crypto"
import { FRAGMENT_DIR, readFragments } from "./changelog-fragments.ts"
import { renderReleaseLogs } from "./stamp-release-changelog.ts"

export type Notes = ReadonlyMap<string, string>
export type Cut = { tag: string; source: Notes; published: Notes }
export type Transition = { after: Notes; cut?: Cut; revertedFragments?: ReadonlyMap<string, string> }
const prefix = FRAGMENT_DIR + "/"
const numericFragment = /^changes\/unreleased\/\d+\.md$/

function blob(text: string): string {
  return createHash("sha1")
    .update(`blob ${Buffer.byteLength(text)}\0`)
    .update(text)
    .digest("hex")
}

export function requireNotes(expected: Notes, actual: Notes): void {
  for (const path of new Set([...expected.keys(), ...actual.keys()])) {
    if (expected.get(path) !== actual.get(path)) throw new Error(`unexpected release-note change: ${path}`)
  }
}

export function releaseHeading(changelog: string) {
  const heading = /^## \[(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\] - (\d{4}-\d{2}-\d{2})$/m.exec(changelog)
  if (!heading) throw new Error("missing dated release in CHANGELOG.md")
  return { version: heading[1], date: heading[2] }
}

// Inputs are immutable Git blobs. The generator stages the returned writes and deletions; the gate compares their
// object IDs instead. A missing filename alone never proves that a particular fragment was published.
export function projectNotes(
  target: Cut,
  start: Notes,
  history: readonly Transition[],
  blobs: ReadonlyMap<string, string>,
) {
  const read = (tree: Notes, path: string) => {
    const id = tree.get(path)
    if (!id) return null
    const text = blobs.get(id)
    if (text === undefined) throw new Error(`missing release-note blob for ${path}`)
    return text
  }
  const consumed = new Map<string, { id: string; tag: string }>()
  const reverted = new Map<string, string>()
  function replay(cut: Cut, current: Notes) {
    const { version, date } = releaseHeading(read(cut.published, "CHANGELOG.md") ?? "")
    if (`v${version}` !== cut.tag) throw new Error(`wrong CHANGELOG.md section for ${cut.tag}`)
    const paths = [...cut.source.keys()].filter((path) => path.startsWith(prefix) && path !== `${prefix}README.md`)
    function render(tree: Notes, remaining: string[]) {
      const writes = new Map<string, string>()
      const expected = new Map(tree)
      if (remaining.length) {
        const fragments = readFragments(
          remaining.map((path) => path.slice(prefix.length)),
          (name) => read(tree, prefix + name) ?? "",
        )
        const { stamped, logs } = renderReleaseLogs(
          fragments,
          read(tree, "CHANGELOG.md") ?? "",
          version,
          date,
          (path) => read(tree, path),
        )
        for (const path of remaining) expected.delete(path)
        writes.set("CHANGELOG.md", stamped)
        for (const [path, text] of logs) writes.set(path, text)
        for (const [path, text] of writes) expected.set(path, blob(text))
      }
      return { expected, remaining, writes }
    }
    if (!paths.length) throw new Error(`no cut fragments for ${cut.tag}`)
    requireNotes(render(cut.source, paths).expected, cut.published)
    const remaining = paths.filter((path) => {
      const id = current.get(path)
      const provenId = id ?? consumed.get(path)?.id ?? reverted.get(path)
      if (provenId !== cut.source.get(path)) throw new Error(`unproven fragment: ${path}`)
      return id !== undefined
    })
    return render(current, remaining)
  }

  let before = start
  for (const { after, cut, revertedFragments } of history) {
    const expected = new Map(before)
    if (cut) {
      const release = replay(cut, before)
      for (const path of release.remaining) {
        const id = before.get(path)
        if (!id) throw new Error(`missing cut fragment: ${path}`)
        consumed.set(path, { id, tag: cut.tag })
        expected.delete(path)
      }
      for (const [path, text] of release.writes) expected.set(path, blob(text))
    }
    // A normal dev commit can add a fragment, and edit or delete (revert) one no cut has claimed. Consumed
    // fragments and the target cut's own fragments stay fixed, except a proven git revert of a pre-pin fragment.
    for (const path of new Set([...before.keys(), ...after.keys()])) {
      if (!numericFragment.test(path) || consumed.has(path)) continue
      const beforeId = before.get(path)
      const id = after.get(path)
      if (beforeId !== undefined && target.source.has(path)) {
        if (id === undefined && revertedFragments?.get(path) === beforeId) {
          reverted.set(path, beforeId)
          expected.delete(path)
        }
        continue
      }
      if (id) expected.set(path, id)
      else expected.delete(path)
    }
    requireNotes(expected, after)
    before = after
  }
  const coverage = [...consumed].filter(([path]) => target.source.has(path))
  const revertedTarget = [...reverted].filter(([path]) => target.source.has(path))
  return {
    ...replay(target, before),
    coverage,
    reverted: revertedTarget,
    intervening: history.flatMap(({ cut }) => (cut ? [cut.tag] : [])),
  }
}
