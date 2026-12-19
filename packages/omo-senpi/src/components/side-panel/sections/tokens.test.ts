import { describe, expect, test } from "bun:test"

import { buildTokenRows } from "./tokens"

describe("token efficiency rows", () => {
	describe("#given a session that has spent tokens", () => {
		describe("#when the section builds", () => {
			test("#then it reports the cache hit rate and the cached/fresh split", () => {
				const rows = buildTokenRows(
					{ input: 480_000, output: 90_000, cacheRead: 1_200_000, cacheWrite: 30_000, cost: 1.5 },
					40,
				)

				expect(rows[0]?.text).toBe("Tokens  70% cached")
				expect(rows[1]).toEqual({ text: "spent   $1.50", color: "muted" })
				expect(rows[2]?.text).toBe("cached  1.2M read · 30K write")
				expect(rows[3]?.text).toBe("fresh   480K in · 90K out")
			})

			test("#then the host's own hit rate wins over the computed share", () => {
				const rows = buildTokenRows(
					{ input: 100, output: 10, cacheRead: 100, cacheWrite: 0, cost: 0, latestCacheHitRate: 91 },
					40,
				)

				expect(rows[0]?.text).toBe("Tokens  91% cached")
			})
		})
	})

	describe("#given a session with no spend or no width", () => {
		describe("#when the section builds", () => {
			test("#then it contributes no rows", () => {
				expect(buildTokenRows(undefined, 40)).toEqual([])
				expect(buildTokenRows({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }, 40)).toEqual([])
				expect(buildTokenRows({ input: 10, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0 }, 0)).toEqual([])
			})
		})
	})
})
