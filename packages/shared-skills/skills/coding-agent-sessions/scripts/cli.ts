#!/usr/bin/env bun
// `bun cli.ts --help`, `bun cli.ts sessions list --source senpi --since 7d --limit 10`, `bun cli.ts mcp` (stdio).
import { runCli } from "./vendor/surface/index.ts"
import { surface } from "./surface.ts"

process.exitCode = await runCli(surface, Bun.argv.slice(2), { cli: "coding-agent-sessions" })
