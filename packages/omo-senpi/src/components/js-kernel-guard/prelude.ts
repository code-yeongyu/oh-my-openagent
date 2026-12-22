import { BUNSHIN_TS_CELL_HINT } from "../../extension/sdk-root-provisioning"

/** Global the prelude installs. Senpi re-runs the snippet only while this name is missing. */
export const JS_KERNEL_GUARD_GLOBAL = "omoJsKernelGuard"

export const PROCESS_EXIT_IN_CELL = "ProcessExitInCell"

export const WEBKIT_BLOCKED_ON_CHROME_FREE_MAC = "WebKitBlockedOnChromeFreeMac"

/**
 * Statements the JS kernel evals before a cell, once the guard global is missing.
 * Guards `process.exit` and blocks unprompted WebKit `new Bun.WebView()` on Chrome-free macOS.
 */
export function jsKernelGuardPreludeSource(): string {
  return [
    `globalThis[${JSON.stringify(JS_KERNEL_GUARD_GLOBAL)}] = true`,
    "process.exit = function omoCellProcessExit(code) {",
    '  const e = new Error("process.exit(" + String(code ?? 0) + ") ran inside a JavaScript cell. The kernel stayed up and its globals were kept.")',
    `  e.name = ${JSON.stringify(PROCESS_EXIT_IN_CELL)}`,
    "  throw e",
    "};",
    ";(() => {",
    '  if (process.platform !== "darwin") return',
    "  const b = globalThis.Bun, W = b && b.WebView",
    '  if (typeof W !== "function" || W.__omoG) return',
    '  const fs = typeof process.getBuiltinModule === "function" ? process.getBuiltinModule("node:fs") : null',
    "  if (!fs) return",
    '  const apps = ["Google Chrome", "Chromium", "Brave Browser", "Microsoft Edge"]',
    '  const hasC = (h) => apps.some((a) => fs.existsSync("/Applications/" + a + ".app") || (h && fs.existsSync(h + "/Applications/" + a + ".app")))',
    '  const loc = (u) => typeof u === "string" && /^(?:about:|data:|file:|https?:\\/\\/(?:localhost|127\\.0\\.0\\.1|\\[::1\\])(?::|\\/|\\?|$))/i.test(u)',
    "  function G(o) {",
    '    const x = o && typeof o === "object" ? o : {}, k = x.backend',
    '    if (k !== "chrome" && k?.type !== "chrome" && x.allowWebKit !== true && !loc(x.url) && !hasC(process.env?.HOME)) {',
    '      const e = new Error("new Bun.WebView() uses bare WebKit on Chrome-free macOS; load the browser skill (`scripts/omowright.mjs`) and call `withManagedChromium(async (browser) => ...)` instead.")',
    `      e.name = ${JSON.stringify(WEBKIT_BLOCKED_ON_CHROME_FREE_MAC)}`,
    "      throw e",
    "    }",
    "    return new W(o)",
    "  }",
    "  G.prototype = W.prototype; Object.setPrototypeOf(G, W); G.__omoG = true",
    '  try { Object.defineProperty(b, "WebView", { value: G, configurable: true, writable: true }) } catch { b.WebView = G }',
    "})()",
  ].join("\n")
}

export function jsKernelGuardDocumentation(platform: NodeJS.Platform = process.platform): string {
  const base = `${BUNSHIN_TS_CELL_HINT} Calling process.exit inside a JS cell throws ${PROCESS_EXIT_IN_CELL} and leaves the kernel and its globals in place.`
  if (platform !== "darwin") return base
  return `${base} On a Chrome-free Mac, new Bun.WebView() throws ${WEBKIT_BLOCKED_ON_CHROME_FREE_MAC}; use the browser skill's loadOmowright() and withManagedChromium() instead.`
}

export function createJsKernelGuardPrelude(platform: NodeJS.Platform = process.platform) {
  return {
    javascript: jsKernelGuardPreludeSource(),
    python: `${JS_KERNEL_GUARD_GLOBAL} = True\n`,
    documentation: jsKernelGuardDocumentation(platform),
    exports: [JS_KERNEL_GUARD_GLOBAL],
  } as const
}
