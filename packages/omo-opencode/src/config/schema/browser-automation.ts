import { z } from "zod"

export const BrowserAutomationProviderSchema = z.enum(["playwright", "dev-browser", "playwright-cli"], {
  // The rejected input is not echoed: a misplaced value can be a credential (#10975).
  error: () =>
    "This browser provider is no longer supported; use the built-in browser path: Bun.WebView / playwright-core scripts",
})

export const BrowserAutomationConfigSchema = z.object({
  /**
   * Browser automation provider to use for the "playwright" skill.
   * - "playwright": Uses Playwright MCP server (@playwright/mcp) - default
   * - "dev-browser": Uses dev-browser skill with persistent browser state
   * - "playwright-cli": Uses Playwright CLI (@playwright/cli) - token-efficient CLI alternative
   */
  provider: BrowserAutomationProviderSchema.default("playwright"),
  /**
   * Extra CLI arguments appended to the default `@playwright/mcp@latest`
   * invocation. Only applied when `provider` is `"playwright"`.
   *
   * The Playwright MCP server defaults to launching the `chrome` channel from
   * a system-wide Chrome install (typically `/opt/google/chrome/chrome` on
   * Linux). In sandboxed environments (containers, dev containers, CI runners,
   * remote coding sandboxes) that binary is often absent, and Playwright's
   * bundled Chromium under `PLAYWRIGHT_BROWSERS_PATH` must be used instead.
   *
   * Common overrides:
   * - `["--headless", "--no-sandbox", "--executable-path", "/path/to/chromium"]`
   *   to point at Playwright's bundled Chromium in a sandboxed container.
   *
   * This option is honored only from user config. Walked project config cannot
   * set raw Playwright process arguments.
   *
   * See https://github.com/microsoft/playwright-mcp for the full flag list.
   */
  playwright_mcp_args: z.array(z.string()).optional(),
  /**
   * Environment variables declared on the `playwright` MCP server entry. Only
   * applied when `provider` is `"playwright"`.
   *
   * Extension mode (`["--extension"]` in `playwright_mcp_args`) needs
   * `PLAYWRIGHT_MCP_EXECUTABLE_PATH`, `PWTEST_EXTENSION_USER_DATA_DIR` and
   * `PLAYWRIGHT_MCP_EXTENSION_TOKEN`. The skill MCP client strips secret-shaped
   * keys (`*_TOKEN`, `*_KEY`, ...) from the inherited environment before it
   * spawns a server, so a globally exported token never arrives; declare it
   * here instead.
   *
   * Like `playwright_mcp_args`, this option is honored only from user config:
   * walked project config must not hand arbitrary environment to a child
   * process.
   */
  playwright_mcp_env: z.record(z.string(), z.string()).optional(),
})

export type BrowserAutomationProvider = z.infer<typeof BrowserAutomationProviderSchema>
export type BrowserAutomationConfig = z.infer<typeof BrowserAutomationConfigSchema>
