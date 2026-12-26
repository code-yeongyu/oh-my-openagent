import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import type { PanelSkill } from "../types"

/** Directories the runtime discovers skills in, highest precedence first. */
function skillRoots(cwd: string): readonly { dir: string; scope: string }[] {
	const home = homedir()
	return [
		{ dir: join(cwd, ".omo", "skills"), scope: "project" },
		{ dir: join(cwd, ".agents", "skills"), scope: "project" },
		{ dir: join(cwd, ".opencode", "skills"), scope: "project" },
		{ dir: join(home, ".omo", "agent", "skills"), scope: "user" },
		{ dir: join(home, ".config", "opencode", "skills"), scope: "user" },
	]
}

/** Names the config switched off, so they stay visible but cannot be used. */
function disabledSkillNames(): ReadonlySet<string> {
	const names = new Set<string>()
	for (const file of [join(homedir(), ".omo", "omo.jsonc"), join(homedir(), ".omo", "omo.json")]) {
		if (!existsSync(file)) continue
		try {
			const match = /"disabled_skills"\s*:\s*\[([^\]]*)\]/.exec(readFileSync(file, "utf8"))
			if (match?.[1] === undefined) continue
			for (const raw of match[1].split(",")) {
				const name = raw.trim().replace(/^"|"$/g, "")
				if (name !== "") names.add(name)
			}
		} catch {}
	}
	return names
}

/** A skill counts as usable when its SKILL.md parses and carries a name. */
function readSkill(dir: string): string | undefined {
	const file = join(dir, "SKILL.md")
	if (!existsSync(file)) return undefined
	try {
		const text = readFileSync(file, "utf8")
		if (!text.startsWith("---")) return undefined
		const end = text.indexOf("\n---", 3)
		if (end < 0) return undefined
		const front = text.slice(3, end)
		const named = /^name:\s*(.+)$/m.exec(front)
		const described = /^description:\s*(.+)$/m.exec(front)
		if (named?.[1] === undefined || described?.[1] === undefined) return undefined
		return named[1].trim().replace(/^["']|["']$/g, "")
	} catch {
		return undefined
	}
}

let cache: { at: number; skills: readonly PanelSkill[] } | undefined

/**
 * Skills on disk, one row each. Cached because the column re-renders on every keystroke
 * and the directory never changes mid-session in practice.
 */
export function discoverSkills(cwd: string, now = Date.now()): readonly PanelSkill[] {
	if (cache !== undefined && now - cache.at < 5000) return cache.skills
	const disabled = disabledSkillNames()
	const found: PanelSkill[] = []
	const seen = new Set<string>()
	for (const root of skillRoots(cwd)) {
		let entries: readonly string[]
		try {
			if (!statSync(root.dir).isDirectory()) continue
			entries = readdirSync(root.dir)
		} catch {
			continue
		}
		for (const entry of entries) {
			if (entry.startsWith(".")) continue
			const parsed = readSkill(join(root.dir, entry))
			const name = parsed ?? entry
			if (seen.has(name)) continue
			seen.add(name)
			found.push({ name, available: parsed !== undefined && !disabled.has(name), scope: root.scope })
		}
	}
	found.sort((left, right) => left.name.localeCompare(right.name))
	cache = { at: now, skills: found }
	return found
}

/** Test seam: drop the memoised scan. */
export function resetSkillCache(): void {
	cache = undefined
}
