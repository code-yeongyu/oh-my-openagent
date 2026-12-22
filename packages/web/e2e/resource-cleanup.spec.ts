import { expect, test } from "@playwright/test"

interface ResourceSnapshot {
  readonly listeners: Record<string, number>
  readonly resizeObserversCreated: number
  readonly resizeObserversDisconnected: number
}

interface ResourceProbe {
  readonly snapshot: () => ResourceSnapshot
  readonly reset: () => void
  classMutations: () => number
}

declare global {
  interface Window {
    __omo17507: ResourceProbe
  }
}

const trackedEvents = ["scrollend", "resize", "scroll"] as const

test.beforeEach(async ({ page }) => {
  await page.addInitScript((events) => {
    const listeners = new Map<string, number>()
    const key = (target: EventTarget, type: string): string => {
      const owner = target === window ? "window" : target === document ? "document" : "other"
      return owner + ":" + type
    }
    const add = EventTarget.prototype.addEventListener
    const remove = EventTarget.prototype.removeEventListener
    EventTarget.prototype.addEventListener = function (type, listener, options) {
      if (events.includes(type as (typeof events)[number])) {
        const name = key(this, type)
        listeners.set(name, (listeners.get(name) ?? 0) + 1)
      }
      return add.call(this, type, listener, options)
    }
    EventTarget.prototype.removeEventListener = function (type, listener, options) {
      if (events.includes(type as (typeof events)[number])) {
        const name = key(this, type)
        listeners.set(name, Math.max(0, (listeners.get(name) ?? 0) - 1))
      }
      return remove.call(this, type, listener, options)
    }
    const OriginalResizeObserver = window.ResizeObserver
    const dagObservers = new WeakSet<ResizeObserver>()
    let resizeObserversCreated = 0
    let resizeObserversDisconnected = 0
    window.ResizeObserver = class extends OriginalResizeObserver {
      observe(target: Element, options?: ResizeObserverOptions): void {
        if (!dagObservers.has(this) && target.closest('[data-testid="hero-dag"]') !== null) {
          dagObservers.add(this)
          resizeObserversCreated += 1
        }
        super.observe(target, options)
      }
      disconnect(): void {
        if (dagObservers.delete(this)) {
          resizeObserversDisconnected += 1
        }
        super.disconnect()
      }
    }
    window.__omo17507 = {
      snapshot: (): ResourceSnapshot => ({
        listeners: Object.fromEntries(listeners),
        resizeObserversCreated,
        resizeObserversDisconnected,
      }),
      reset: (): void => {
        resizeObserversCreated = 0
        resizeObserversDisconnected = 0
      },
      classMutations: (): number => 0,
    }
  }, trackedEvents)
})

test("reveal mode removes every global listener when its block unmounts", async ({ page }) => {
  await page.goto("/")
  const before = await page.evaluate(() => window.__omo17507.snapshot())
  await page.getByRole("contentinfo").getByRole("link", { name: "Manifesto" }).click()
  await expect(page).toHaveURL(/\/manifesto$/)
  await expect(page.locator(".lit-read").first()).toHaveAttribute("data-lit-mode", "observer")
  await page.getByRole("banner").getByRole("link", { name: "OmO" }).click()
  await expect(page).toHaveURL(/\/$/)

  const after = await page.evaluate(() => window.__omo17507.snapshot())
  for (const event of ["document:scrollend", "window:resize", "window:scroll"]) {
    expect(after.listeners[event] ?? 0).toBe(before.listeners[event] ?? 0)
  }
})

test("quiet DAG ticks do not recreate ResizeObserver or re-arm the camera tween", async ({
  page,
}) => {
  await page.clock.install()
  await page.goto("/")
  const dag = page.getByTestId("hero-dag")
  const canvas = dag.locator("[data-dag-canvas]")
  await dag.scrollIntoViewIfNeeded()
  await expect(dag.locator('[data-dag-node="plan-interview"]')).toHaveAttribute(
    "data-node-state",
    "running",
  )
  await page.waitForFunction(() => window.__omo17507.snapshot().resizeObserversCreated > 0)
  // Step past the 340ms initial fit tween (which also pauses the fake clock) and wait for the
  // observable settled class before resetting counters, so pre-existing tween work never lands
  // inside the measured window.
  await page.clock.runFor(400)
  await expect(canvas).not.toHaveClass(/transition-transform/)
  await page.evaluate(() => {
    let mutations = 0
    const target = document.querySelector('[data-testid="hero-dag"] [data-dag-canvas]')
    if (target === null) throw new Error("DAG canvas missing")
    const observer = new MutationObserver(() => {
      mutations += 1
    })
    observer.observe(target, { attributes: true, attributeFilter: ["class"] })
    window.__omo17507.classMutations = () => mutations
  })
  await page.evaluate(() => window.__omo17507.reset())
  await page.clock.runFor(300)

  const snapshot = await page.evaluate(() => window.__omo17507.snapshot())
  expect(snapshot.resizeObserversCreated).toBe(0)
  expect(snapshot.resizeObserversDisconnected).toBe(0)
  expect(await page.evaluate(() => window.__omo17507.classMutations())).toBe(0)
})

test("same-wave DAG activity updates do not recreate ResizeObserver or re-arm the camera tween", async ({
  page,
}) => {
  await page.clock.install()
  await page.goto("/")
  const dag = page.getByTestId("hero-dag")
  const canvas = dag.locator("[data-dag-canvas]")
  const planNode = dag.locator('[data-dag-node="plan-interview"]')
  await dag.scrollIntoViewIfNeeded()
  await expect(planNode).toHaveAttribute("data-node-state", "running")
  await page.waitForFunction(() => window.__omo17507.snapshot().resizeObserversCreated > 0)
  await page.clock.runFor(400)
  await expect(canvas).not.toHaveClass(/transition-transform/)
  await page.evaluate(() => {
    let mutations = 0
    const target = document.querySelector('[data-testid="hero-dag"] [data-dag-canvas]')
    if (target === null) throw new Error("DAG canvas missing")
    const observer = new MutationObserver(() => {
      mutations += 1
    })
    observer.observe(target, { attributes: true, attributeFilter: ["class"] })
    window.__omo17507.classMutations = () => mutations
  })
  await page.evaluate(() => window.__omo17507.reset())
  // Advance in 200ms steps until the atMs=2000 same-wave activity update renders on wave 0.
  for (let step = 0; step < 8; step += 1) {
    const text = (await planNode.textContent()) ?? ""
    if (text.includes("interviewing:")) break
    await page.clock.runFor(200)
  }
  await expect(planNode).toContainText("interviewing:")

  const snapshot = await page.evaluate(() => window.__omo17507.snapshot())
  expect(snapshot.resizeObserversCreated).toBe(0)
  expect(snapshot.resizeObserversDisconnected).toBe(0)
  expect(await page.evaluate(() => window.__omo17507.classMutations())).toBe(0)
})
