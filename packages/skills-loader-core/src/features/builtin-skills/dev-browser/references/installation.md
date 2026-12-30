# Dev Browser Installation Guide

This guide covers installing upstream `dev-browser` v1.0.0 (CLI + persistent daemon on macOS and glibc Linux) as well as the legacy v0.2 skill/server workflow (including Windows).

## Upstream CLI Installation (dev-browser v1.0.0, Recommended)

`dev-browser` v1.0.0 ships as a standalone CLI binary bundling Bun and Puppeteer. State lives under `~/.dev-browser/v1`.

### Prerequisites

- macOS (Apple Silicon or Intel) or glibc Linux (x64 or arm64); Windows and musl Linux are not yet supported by the v1.0.0 CLI
- Node.js / npm (or pnpm / bun) to install the global package; Node is not required after installation
- An installed Chrome binary (or set `DEV_BROWSER_CHROME` to point to one)

### Install the CLI

```bash
npm install -g dev-browser
```

If your package manager blocks lifecycle scripts, approve or rebuild the global package (`npm rebuild -g dev-browser`, `pnpm approve-builds -g dev-browser`, or `bun pm -g trust dev-browser`). The CLI will also attempt to fetch its binary on first use. Set `DEV_BROWSER_DOWNLOAD_BASE` for a private mirror, or `DEV_BROWSER_SKIP_DOWNLOAD=1` if installing the binary manually from [GitHub Releases](https://github.com/SawyerHood/dev-browser/releases).

On Ubuntu, snap-packaged Chromium cannot read `~/.dev-browser/v1`; point `DEV_BROWSER_CHROME` at a non-snap Chrome binary (or run `dev-browser install` if no usable Chrome is present).

### Quick Start (v1.0.0)

```bash
# Run a script against a launched headless browser (daemon stays warm between calls)
dev-browser --headless <<'EOF'
const page = await browser.getPage("main");
await page.goto("https://example.com");
console.log(await page.title());
EOF

# Launch Chrome with a dedicated remote-debugging profile and attach to it
dev-browser chrome
dev-browser --connect <<'EOF'
console.log(await browser.listPages());
EOF

# Stop a launched browser / daemon
dev-browser stop
```

Chrome 136+ ignores remote-debugging flags on the default profile; `dev-browser chrome` handles this by using a dedicated profile and verifying startup.

### MCP & Agent Skill Registration (v1.0.0)

```bash
# Optional: register the MCP server (exposes dev_browser_run, dev_browser_pages, dev_browser_browsers, dev_browser_stop, dev_browser_help)
claude mcp add dev-browser -- dev-browser mcp --headless

# Optional: install the upstream skill into local agent directories
dev-browser install-skill --codex   # ~/.codex/skills/dev-browser/SKILL.md
dev-browser install-skill --claude  # ~/.claude/skills/dev-browser/SKILL.md
```

Run `dev-browser --help` for the full v1.0.0 script API (`browser.getPage`, `page.snapshot({ interactive: true })`, `page.click("ref/e12")`, `page.shot()`, `page.waitForLoad()`, `page.fill()`).

### Upgrading from 0.2 or doobie

Version 1.0.0 replaces the Playwright/QuickJS 0.2 implementation with Puppeteer/Bun under `~/.dev-browser/v1`. Scripts written for 0.2 should switch `snapshotForAI()` / `getByRef()` to `page.snapshot()` / `ref/eN`. To migrate durable doobie state:

```bash
doobie stop
dev-browser migrate-from-doobie
```

## Permissions

To skip permission prompts in Claude Code, add to `~/.claude/settings.json` (or `.claude/settings.json` for one project):

```json
{
  "permissions": {
    "allow": ["Bash(dev-browser *)"]
  }
}
```

For the legacy v0.2 skill workflow:

```json
{
  "permissions": {
    "allow": ["Skill(dev-browser:dev-browser)", "Bash(npx tsx:*)"]
  }
}
```

## Legacy v0.2 Skill / Server Setup (Windows & Existing Local Checkouts)

If you are using the legacy `skills/dev-browser/server.sh` (or `server.js` on Windows) workflow bundled by the built-in skill:

### Prerequisites

- [Node.js](https://nodejs.org) v18 or later with npm
- Git (for cloning a local copy if needed)

### Install Dependencies

```bash
cd ~/.config/opencode/skills/dev-browser
npm install
```

**Windows (PowerShell):**
```powershell
cd "$env:USERPROFILE\.config\opencode\skills\dev-browser"
npm install
```

### Start the Server

#### Standalone Mode (New Browser Instance)

**macOS/Linux:**
```bash
cd ~/.config/opencode/skills/dev-browser
./server.sh &
# Or for headless:
./server.sh --headless &
```

**Windows (PowerShell):**
```powershell
cd "$env:USERPROFILE\.config\opencode\skills\dev-browser"
Start-Process -NoNewWindow -FilePath "node" -ArgumentList "server.js"
# Or for headless:
Start-Process -NoNewWindow -FilePath "node" -ArgumentList "server.js", "--headless"
```

**Windows (CMD):**
```cmd
cd %USERPROFILE%\.config\opencode\skills\dev-browser
start /B node server.js
```

Wait for the `Ready` message before running scripts.

#### Extension Mode (Legacy Relay for Existing Chrome)

**macOS/Linux:**
```bash
cd ~/.config/opencode/skills/dev-browser
npm run start-extension &
```

**Windows (PowerShell):**
```powershell
cd "$env:USERPROFILE\.config\opencode\skills\dev-browser"
Start-Process -NoNewWindow -FilePath "npm" -ArgumentList "run", "start-extension"
```

Wait for `Extension connected` message. If using the legacy Chrome extension from [GitHub Releases](https://github.com/SawyerHood/dev-browser/releases), extract `extension.zip` to `~/.dev-browser-extension` (or `%USERPROFILE%\.dev-browser-extension`), load unpacked in `chrome://extensions` with Developer mode enabled, and toggle the extension to "Active".

## Troubleshooting

### Server or Daemon Won't Start

**Check Node.js version (legacy server):**
```bash
node --version  # Should be v18+
```

**Check port availability:**
```bash
# macOS/Linux
lsof -i :9222

# Windows
netstat -ano | findstr :9222
```

### Chrome / Playwright Installation Issues

Use installed Chrome rather than downloading a managed browser. With `dev-browser` v1.0.0, set `DEV_BROWSER_CHROME` to your installed Chrome path if auto-discovery fails. For Playwright-based workflows from js eval, write and run a `playwright-core` script with `chromium.launch({ channel: "chrome" })`. For authenticated sessions, clone the profile first and use `launchPersistentContext` on the clone, never the live profile. If Chrome is absent, report that prerequisite instead of installing a browser.

### Windows-Specific Issues

**Execution Policy:**
If PowerShell scripts are blocked:
```powershell
Set-ExecutionPolicy -ExecutionPolicy RemoteSigned -Scope CurrentUser
```

**Path Issues:**
Use forward slashes or escaped backslashes in paths:
```powershell
# Good
cd "$env:USERPROFILE/.config/opencode/skills/dev-browser"
# Also good
cd "$env:USERPROFILE\.config\opencode\skills\dev-browser"
```

### Extension Not Connecting (Legacy Mode)

1. Ensure extension is "Active" (click icon to toggle)
2. Check relay server is running (`npm run start-extension`)
3. Look for `Extension connected` message in console
4. Try reloading the extension in `chrome://extensions`

## Updating

**v1.0.0 CLI:**
```bash
npm install -g dev-browser@latest
```

**Legacy local skill checkout:**
```bash
cd ~/.config/opencode/skills/dev-browser
git pull
npm install
```
