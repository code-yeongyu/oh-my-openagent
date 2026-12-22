import { expect, test } from "bun:test"
import { createWebViewRenderer } from "./webview"

test("default renderer uses the real Bun.WebView path", async () => {
  const renderer = createWebViewRenderer()
  try {
    const snapshot = await renderer.render({
      target: { kind: "html", html: "<!doctype html><html><body><main>real webview</main></body></html>" },
      viewport: { width: 320, height: 200 },
    })
    expect(snapshot.elements.some((element) => element.text.includes("real webview"))).toBe(true)
  } finally {
    await renderer.close()
  }
})
