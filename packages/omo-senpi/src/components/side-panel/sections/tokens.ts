import { compactTokens } from "../format/units"
import type { PanelRow } from "../types"
import type { PanelSessionTotals } from "./session"
import { field, heading } from "./layout"

/**
 * What the tokens bought: how much of the prompt came back from the provider's cache.
 * A session that has not spoken yet has nothing to say, so it contributes no rows.
 */
export function buildTokenRows(totals: PanelSessionTotals | undefined, width: number): readonly PanelRow[] {
	if (width <= 0 || totals === undefined) return []
	const prompt = totals.input + totals.cacheRead + totals.cacheWrite
	if (prompt + totals.output === 0) return []
	const percent =
		totals.latestCacheHitRate ?? (prompt > 0 ? (totals.cacheRead / prompt) * 100 : undefined)
	const rounded = percent === undefined ? undefined : Math.round(percent)
	const rows: PanelRow[] = [heading("TOKENS", rounded === undefined ? undefined : `${rounded}% cached`)]
	if (totals.cost !== undefined) rows.push(field("spent", `$${totals.cost.toFixed(2)}`, "muted"))
	rows.push(field("cached", `${compactTokens(totals.cacheRead)} read · ${compactTokens(totals.cacheWrite)} write`, "muted"))
	rows.push(field("fresh", `${compactTokens(totals.input)} in · ${compactTokens(totals.output)} out`, "muted"))
	return rows
}
