import { truncateVisible } from "../format/truncate"
import type { PanelRow, PanelSkill } from "../types"
import { heading } from "./layout"

const ON = "●"
const OFF = "○"

/** The same rows without the heading, for the popup that lists every skill. */
export function buildSkillListRows(skills: readonly PanelSkill[], width: number): readonly PanelRow[] {
	if (width <= 0) return []
	return skills.map((skill) => {
		const lamp = skill.available ? ON : OFF
		return {
			text: truncateVisible(`${lamp} ${skill.name}`, width),
			segments: [
				{ text: `${lamp} `, color: skill.available ? "success" : "muted" },
				{ text: skill.name, color: "white" },
			],
		}
	})
}

/** How many skills this session can use, out of all it discovered. */
export function skillCounts(skills: readonly PanelSkill[]): { readonly usable: number; readonly total: number } {
	return { usable: skills.filter((skill) => skill.available).length, total: skills.length }
}

/** Skills, one row each: the same lamp shape the agent rows use, then the name. */
export function buildSkillRows(
	skills: readonly PanelSkill[],
	width: number,
	maxRows = 6,
	collapsed = false,
): readonly PanelRow[] {
	if (width <= 0 || skills.length === 0) return []
	const usable = skills.filter((skill) => skill.available).length
	const rows: PanelRow[] = [
		{
			...heading("Skills", `${usable}/${skills.length}`, { expanded: !collapsed }),
			action: { kind: "section", id: "skills" },
		},
	]
	if (collapsed) return rows
	const shown = skills.slice(0, maxRows)
	for (const skill of shown) {
		const lamp = skill.available ? ON : OFF
		rows.push({
			text: truncateVisible(`${lamp} ${skill.name}`, width),
			segments: [
				{ text: `${lamp} `, color: skill.available ? "success" : "muted" },
				{ text: skill.name, color: "white" },
			],
		})
	}
	if (skills.length > shown.length) {
		rows.push({
			text: truncateVisible(`  +${skills.length - shown.length} more`, width),
			color: "muted",
			action: { kind: "skills" },
		})
	}
	return rows
}
