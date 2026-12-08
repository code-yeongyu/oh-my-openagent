import { describe, expect, test } from "bun:test"

import { makeManager } from "./__fixtures__/manager-fakes"
import { endpointHost, taskRoute } from "./task-route"
import type { ChildPlanner } from "./types"

// omo#10378: a started task reports the route it resolved - provider, model, effort and gateway - at start.
describe("task route", () => {
  test("#given a resolved model #when the route is built #then provider, model, effort and gateway are named", () => {
    expect(
      taskRoute(
        {
          source: "category",
          provider: "opengateway",
          model_id: "deepseek/deepseek-v4-pro",
          display: "x",
          reasoning: "high",
        },
        () => "gateway.example.test",
      ),
    ).toEqual({
      provider: "opengateway",
      model: "deepseek/deepseek-v4-pro",
      effort: "high",
      gateway: "gateway.example.test",
    })
    expect(taskRoute(undefined, () => "x")).toBeUndefined()
  })

  test("#given registry models #when their endpoint host is read #then a base URL gives its host and anything else none", () => {
    expect(endpointHost({ baseUrl: "https://gateway.example.test:8443/v1" })).toBe("gateway.example.test:8443")
    expect(endpointHost({ baseUrl: "not a url" })).toBeUndefined()
    expect(endpointHost(undefined)).toBeUndefined()
  })

  test("#given a manager wired with the gateway lookup #when a task starts #then its start result carries the route", async () => {
    const planner: ChildPlanner = (spec) => ({
      kind: "resolved",
      plan: {
        model: "opencodex/glm-5.3",
        resolved_model: {
          source: "category",
          provider: "opencodex",
          model_id: "glm-5.3",
          display: "GLM",
          variant: "max",
        },
        ...(spec.category === undefined ? {} : { category: spec.category }),
      },
    })
    const lookups: string[] = []
    const { manager } = makeManager({
      planner,
      resolveRouteGateway: (provider, modelId) => (lookups.push(`${provider}/${modelId}`), "codex.example.test"),
    })
    const started = await manager.start({ prompt: "go", parent_session_id: "parent", depth: 0, category: "quick" })
    expect(started.kind === "started" ? started.route : started.kind).toEqual({
      provider: "opencodex",
      model: "glm-5.3",
      effort: "max",
      gateway: "codex.example.test",
    })
    expect(lookups).toEqual(["opencodex/glm-5.3"])
  })
})
