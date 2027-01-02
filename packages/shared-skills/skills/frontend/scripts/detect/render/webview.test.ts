import { afterEach, describe, expect, test } from "bun:test"
import { createWebViewRenderer } from "./webview"

const KERNEL_BUN = Symbol.for("senpi.kernel.bun")

describe("createWebViewRenderer (#18049)", () => {
  afterEach(() => {
    Reflect.deleteProperty(globalThis, KERNEL_BUN)
  })

  test("uses globalThis[Symbol.for('senpi.kernel.bun')].WebView when installed", async () => {
    const constructed: unknown[] = []
    const navigated: string[] = []
    let closed = false

    class FakeWebView {
      constructor(opts: unknown) {
        constructed.push(opts)
      }
      async navigate(url: string): Promise<void> {
        navigated.push(url)
      }
      async cdp(): Promise<void> {}
      async evaluate(script: string): Promise<unknown> {
        if (script.includes("requestAnimationFrame") || script.includes("document.fonts")) return true
        return {
          viewport: { width: 400, height: 300 },
          scrollWidth: 400,
          scrollHeight: 300,
          elements: [],
          consoleErrors: [],
        }
      }
      async close(): Promise<void> {
        closed = true
      }
    }

    Reflect.set(globalThis, KERNEL_BUN, { WebView: FakeWebView })

    const renderer = createWebViewRenderer({ backend: "webkit" })
    try {
      const snapshot = await renderer.render({
        target: { kind: "html", html: "<main><p>hello</p></main>" },
        viewport: { width: 400, height: 300 },
      })
      expect(constructed).toEqual([{ width: 400, height: 300, backend: "webkit" }])
      expect(navigated).toHaveLength(1)
      expect(navigated[0]).toStartWith("file://")
      expect(closed).toBe(true)
      expect(snapshot.elements).toEqual([])
    } finally {
      await renderer.close()
    }
  })
})
