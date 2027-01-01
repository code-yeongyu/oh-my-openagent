import { expect, spyOn, test } from "bun:test"
import { unsafeTestValue } from "../../../../../../../test-support/unsafe-test-value"
import { createWebViewRenderer } from "./webview"

test("#given the chrome backend #when a page is rendered #then the check runs in a browser it starts itself", async () => {
  const requested: unknown[] = []
  const bun = unsafeTestValue<{ WebView: (options?: Bun.WebView.ConstructorOptions) => unknown }>(Bun)
  const webView = spyOn(bun, "WebView").mockImplementation((options) => {
    requested.push(options?.backend)
    throw new Error("no browser in this test")
  })
  const renderer = createWebViewRenderer({ backend: "chrome" })

  try {
    await expect(
      renderer.render({ target: { kind: "html", html: "<p>text</p>" }, viewport: { width: 320, height: 800 } }),
    ).rejects.toThrow("no browser in this test")
  } finally {
    webView.mockRestore()
    await renderer.close()
  }

  expect(requested).toEqual([{ type: "chrome", url: false }])
})
