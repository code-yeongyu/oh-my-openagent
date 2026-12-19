import { describe, expect, test } from "bun:test"

import type { PanelChild } from "../store"
import { buildAgentCardRows, buildAgentRows, groupAgents, type PanelConfiguredAgent } from "./agents"

const child = (overrides: Partial<PanelChild> = {}): PanelChild => ({
	id: "c1",
	name: "explore",
	status: "running",
	startedAt: 0,
	...overrides,
})

const configured: readonly PanelConfiguredAgent[] = [
	{ name: "sisyphus", model: "my-provider-codex/gpt-6.2-sol" },
	{ name: "explore", model: "my-provider/deepseek-v4.1-flash" },
	{ name: "oracle", model: "my-provider-codex/gpt-6.2-sol" },
]

const texts = (rows: readonly { text: string }[]): string[] => rows.map((row) => row.text)

describe("agent rows", () => {
	describe("#given a configuration whose agents never ran", () => {
		describe("#when the section builds", () => {
			test("#then every configured agent gets a row with its configured model", () => {
				const rows = buildAgentRows([], 1_000, 60, configured)

				expect(rows[0]?.text).toBe("Agents  3 idle")
				expect(texts(rows).slice(1)).toEqual([
					"○ explore  my-provider/deepseek-v4.1-flash",
					"○ oracle  my-provider-codex/gpt-6.2-sol",
					"○ sisyphus  my-provider-codex/gpt-6.2-sol",
				])
			})
		})
	})

	describe("#given a running child and its configured entry", () => {
		describe("#when the section builds", () => {
			test("#then there is one row, showing the model the task actually runs", () => {
				const rows = buildAgentRows(
					[child({ model: "fallback/model" })],
					1_000,
					60,
					configured,
				)

				expect(rows[0]?.text).toBe("Agents  1 running · 2 idle")
				expect(texts(rows)).toContain("● explore  fallback/model")
				expect(texts(rows).filter((text) => text.includes("explore"))).toHaveLength(1)
			})

			test("#then two tasks of one agent count as concurrency on that single row", () => {
				const rows = buildAgentRows(
					[child({ id: "a" }), child({ id: "b" })],
					1_000,
					60,
					configured,
				)

				expect(texts(rows).filter((text) => text.includes("explore"))).toEqual(["● explore  ×2"])
			})
		})
	})

	describe("#given failed, running and waiting work together", () => {
		describe("#when the rows are ordered", () => {
			test("#then error sorts before running before waiting before idle", () => {
				const rows = buildAgentRows(
					[
						child({ id: "a", name: "zeta", status: "finished", finishedAt: 5 }),
						child({ id: "b", name: "beta", status: "failed" }),
						child({ id: "c", name: "alpha", status: "queued" }),
					],
					1_000,
					60,
					[{ name: "omega", model: "m/1" }],
				)

				expect(texts(rows).slice(1).map((text) => text.slice(2).split("  ")[0])).toEqual([
					"beta",
					"alpha",
					"omega",
					"zeta",
				])
			})
		})
	})

	describe("#given a parked task", () => {
		describe("#when the section builds", () => {
			test("#then it shows the error light instead of idle", () => {
				const parked = child({ status: "resuming", parkedReason: "timeout" })

				expect(groupAgents([parked], configured)[0]?.light).toBe("error")

				const rows = buildAgentRows([parked], 1_000, 60, configured)

				expect(rows[0]?.text).toContain("1 failed")
				expect(texts(rows)).toContain("✖ explore")
			})

			test("#then a live running task stays green", () => {
				expect(groupAgents([child()], configured)[0]?.light).toBe("running")
			})
		})
	})

	describe("#given nothing configured and nothing running", () => {
		describe("#when the section builds", () => {
			test("#then it contributes no heading", () => {
				expect(buildAgentRows([], 1_000, 60)).toEqual([])
				expect(buildAgentRows([], 1_000, 0, configured)).toEqual([])
			})
		})
	})
})

describe("agent card", () => {
	describe("#given a configured agent that never ran", () => {
		describe("#when the viewer builds it", () => {
			test("#then it reports idle, the configured model and no tasks", () => {
				const group = groupAgents([], configured).find((entry) => entry.name === "sisyphus")!

				const rows = buildAgentCardRows(group, 100)

				expect(texts(rows)[0]).toBe("status  ○ idle")
				expect(texts(rows)).toContain("model   my-provider-codex/gpt-6.2-sol")
				expect(texts(rows)).toContain("tasks   none yet")
			})
		})
	})

	describe("#given a failed agent", () => {
		describe("#when the viewer builds it", () => {
			test("#then the raw status is kept so the failure stays visible", () => {
				const group = groupAgents([child({ status: "failed" })])[0]!

				const rows = buildAgentCardRows(group, 100)

				expect(texts(rows)[0]).toBe("status  ✖ failed")
			})
		})
	})
})
