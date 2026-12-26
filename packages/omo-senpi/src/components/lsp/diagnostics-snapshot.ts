export interface DiagnosticsSnapshotEntry {
	readonly filePath: string
	readonly text: string
	readonly blocking: boolean
	readonly at: number
}

const SNAPSHOT_KEY = Symbol.for("omo.lsp.diagnostics.snapshot")
const MAX_ENTRIES = 20

interface SnapshotStore {
	entries: Map<string, DiagnosticsSnapshotEntry>
}

function store(): SnapshotStore {
	const holder = globalThis as unknown as Record<symbol, SnapshotStore | undefined>
	const existing = holder[SNAPSHOT_KEY]
	if (existing !== undefined) return existing
	const created: SnapshotStore = { entries: new Map() }
	holder[SNAPSHOT_KEY] = created
	return created
}

/**
 * The last per-file diagnostics the post-edit pipeline produced, kept in the process so the side
 * panel can draw them without a second LSP round trip. Empty text clears the file's entry.
 */
export function recordPostEditDiagnostics(
	entries: readonly { readonly filePath: string; readonly text: string; readonly blocking: boolean }[],
): void {
	const target = store()
	const at = Date.now()
	for (const entry of entries) {
		if (entry.text.trim() === "") {
			target.entries.delete(entry.filePath)
			continue
		}
		target.entries.set(entry.filePath, { ...entry, at })
	}
	while (target.entries.size > MAX_ENTRIES) {
		const oldest = [...target.entries.values()].sort((left, right) => left.at - right.at)[0]
		if (oldest === undefined) break
		target.entries.delete(oldest.filePath)
	}
}

export function readPostEditDiagnostics(): readonly DiagnosticsSnapshotEntry[] {
	return [...store().entries.values()].sort((left, right) => right.at - left.at)
}
