import { asRecord, finiteNumber, nonEmptyString } from "../guards"
import type { PanelDiagnostic, PanelDiagnostics } from "../sections/diagnostics"

const SNAPSHOT_KEY = Symbol.for("omo.lsp.diagnostics.snapshot")

/** The lsp component's snapshot, read in-process; absent until a post-edit run reports something. */
export function panelDiagnostics(): PanelDiagnostics | undefined {
	const holder = globalThis as unknown as Record<symbol, unknown>
	const entries = asRecord(holder[SNAPSHOT_KEY])?.["entries"]
	if (!(entries instanceof Map)) return undefined
	const items: PanelDiagnostic[] = []
	for (const value of entries.values()) {
		const entry = asRecord(value)
		const filePath = nonEmptyString(entry?.["filePath"])
		const text = nonEmptyString(entry?.["text"])
		const at = finiteNumber(entry?.["at"])
		if (filePath === undefined || text === undefined || at === undefined) continue
		items.push({ filePath, text, blocking: entry?.["blocking"] === true, at })
	}
	if (items.length === 0) return undefined
	items.sort((left, right) => right.at - left.at)
	return {
		items,
		files: items.length,
		blocking: items.filter((item) => item.blocking).length,
	}
}
