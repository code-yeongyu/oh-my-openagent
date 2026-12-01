import type { BuiltinSkill } from "../types"

/**
 * Extra CLI arguments appended to the default `@playwright/mcp@latest` invocation.
 *
 * By default the Playwright MCP server assumes it can launch the `chrome` channel
 * from a system-wide Chrome installation. In sandboxed environments (containers,
 * dev containers, CI runners, remote coding sandboxes) that binary is often
 * absent, and Playwright's bundled Chromium at `PLAYWRIGHT_BROWSERS_PATH` must be
 * used instead. `mcp_args` lets users pass `--executable-path`, `--headless`,
 * `--no-sandbox`, or any other MCP flag without forking the skill definition.
 *
 * See https://github.com/microsoft/playwright-mcp for supported flags.
 */
export interface PlaywrightSkillOptions {
  readonly mcp_args?: readonly string[]
  /**
   * Environment variables handed to the `npx @playwright/mcp` child process.
   *
   * Extension mode (`--extension`) additionally requires
   * `PLAYWRIGHT_MCP_EXECUTABLE_PATH`, `PWTEST_EXTENSION_USER_DATA_DIR` and
   * `PLAYWRIGHT_MCP_EXTENSION_TOKEN`. The MCP client strips secret-shaped keys
   * (`*_TOKEN`, `*_KEY`, ...) from the INHERITED environment before spawning a
   * server, so these values must be declared here to reach it.
   */
  readonly mcp_env?: Readonly<Record<string, string>>
}

const BASE_MCP_ARGS = ["@playwright/mcp@latest"] as const

/**
 * Factory returning the `playwright` built-in skill. When `options.mcp_args` is
 * provided the values are appended after `@playwright/mcp@latest`, so the
 * default invocation stays byte-identical to the legacy const-export when
 * called with no options. `options.mcp_env` adds a declared `env` block to the
 * server config only when it holds at least one entry.
 */
export function createPlaywrightSkill(options: PlaywrightSkillOptions = {}): BuiltinSkill {
  const extraArgs = options.mcp_args ?? []
  const env = options.mcp_env ?? {}
  return {
    name: "playwright",
    description:
      "MUST USE for any browser-related tasks. Browser automation via Playwright MCP - verification, browsing, information gathering, web scraping, testing, screenshots, and all browser interactions.",
    template: `# Playwright Browser Automation

This skill provides browser automation capabilities via the Playwright MCP server.`,
    mcpConfig: {
      playwright: {
        command: "npx",
        args: [...BASE_MCP_ARGS, ...extraArgs],
        ...(Object.keys(env).length > 0 ? { env: { ...env } } : {}),
      },
    },
  }
}

/**
 * Backward-compatible singleton export. New callers should prefer
 * `createPlaywrightSkill()` so environment-specific MCP args can flow through
 * from user config without re-declaring the skill.
 */
export const playwrightSkill: BuiltinSkill = createPlaywrightSkill()
