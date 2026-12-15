import { describe, expect, test } from "bun:test"

import { recheckAfterCatalogRefresh, refreshableModelCatalog, type RefreshableModelCatalog } from "./catalog-refresh"

type RefreshCall = Parameters<RefreshableModelCatalog["refresh"]>[0]

function fakeCatalog(onRefresh: () => Promise<void> | void = () => {}) {
  const calls: RefreshCall[] = []
  const catalog: RefreshableModelCatalog = {
    refresh: async (options) => {
      calls.push(options)
      await onRefresh()
      return { errors: new Map() }
    },
  }
  return { catalog, calls }
}

function listing(initiallyListed: boolean) {
  const state = { listed: initiallyListed, checks: [] as boolean[] }
  return {
    state,
    check: (afterRefresh: boolean) => {
      state.checks.push(afterRefresh)
      return state.listed ? "served" : "refused"
    },
  }
}

describe("recheckAfterCatalogRefresh", () => {
  test("#given a check that already lists the model #when rechecked #then no refresh runs", async () => {
    const { catalog, calls } = fakeCatalog()
    const { check, state } = listing(true)

    const result = await recheckAfterCatalogRefresh({ check, missed: (r) => r === "refused", catalog, env: {} })

    expect(result).toBe("served")
    expect(calls).toEqual([])
    expect(state.checks).toEqual([false])
  })

  test("#given a miss the refresh resolves #when rechecked #then one forced network refresh runs and the re-check answers", async () => {
    const { check, state } = listing(false)
    const { catalog, calls } = fakeCatalog(() => {
      state.listed = true
    })

    const result = await recheckAfterCatalogRefresh({ check, missed: (r) => r === "refused", catalog, env: {} })

    expect(result).toBe("served")
    expect(calls).toMatchObject([{ allowNetwork: true, force: true }])
    expect(state.checks).toEqual([false, true])
  })

  test("#given a model absent even after the refresh #when rechecked #then the refusal stands after exactly one refresh", async () => {
    const { catalog, calls } = fakeCatalog()
    const { check, state } = listing(false)

    const result = await recheckAfterCatalogRefresh({ check, missed: (r) => r === "refused", catalog, env: {} })

    expect(result).toBe("refused")
    expect(calls).toHaveLength(1)
    expect(state.checks).toEqual([false, true])
  })

  test.each(["OMO_OFFLINE", "SENPI_OFFLINE", "PI_OFFLINE"])(
    "#given %s set #when a miss refreshes #then the refresh stays off the network",
    async (name) => {
      const { catalog, calls } = fakeCatalog()

      await recheckAfterCatalogRefresh({ check: () => "refused", missed: () => true, catalog, env: { [name]: "1" } })

      expect(calls).toMatchObject([{ allowNetwork: false }])
    },
  )

  test("#given concurrent misses and a later miss inside the reuse window #when rechecked #then they share one refresh until the window passes", async () => {
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const { catalog, calls } = fakeCatalog(() => gate)
    let now = 1_000
    const input = { check: () => "refused", missed: () => true, catalog, env: {}, now: () => now }

    const first = recheckAfterCatalogRefresh(input)
    const second = recheckAfterCatalogRefresh(input)
    release()
    await Promise.all([first, second])
    now += 29_000
    await recheckAfterCatalogRefresh(input)
    expect(calls).toHaveLength(1)

    now += 2_000
    await recheckAfterCatalogRefresh(input)
    expect(calls).toHaveLength(2)
  })

  test("#given a refresh that rejects #when rechecked #then the failure is reported and the re-check still decides", async () => {
    const warnings: string[] = []
    const catalog: RefreshableModelCatalog = { refresh: () => Promise.reject(new Error("gateway down")) }
    const { check, state } = listing(false)

    const result = await recheckAfterCatalogRefresh({
      check,
      missed: (r) => r === "refused",
      catalog,
      env: {},
      warn: (message) => warnings.push(message),
    })

    expect(result).toBe("refused")
    expect(state.checks).toEqual([false, true])
    expect(warnings).toHaveLength(1)
  })

  test("#given no refreshable catalog #when a check misses #then it answers once without a re-check", async () => {
    const { check, state } = listing(false)

    const result = await recheckAfterCatalogRefresh({ check, missed: () => true, catalog: undefined })

    expect(result).toBe("refused")
    expect(state.checks).toEqual([false])
  })
})

describe("refreshableModelCatalog", () => {
  test("#given registries with and without a refreshable runtime #when read #then only the runtime with refresh is returned", () => {
    const runtime = { refresh: async () => ({ errors: new Map() }) }

    expect(refreshableModelCatalog({ modelRuntime: runtime })).toBe(runtime)
    expect(refreshableModelCatalog({ modelRuntime: {} })).toBeUndefined()
    expect(refreshableModelCatalog({ getAvailable: () => [] })).toBeUndefined()
    expect(refreshableModelCatalog(undefined)).toBeUndefined()
  })
})
