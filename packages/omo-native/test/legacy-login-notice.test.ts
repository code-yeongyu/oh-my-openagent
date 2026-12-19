import { expect, test } from "bun:test"
import { legacyLoginNotice } from "../bin/lib/legacy-service-credentials.js"

const tty = { stdin: { isTTY: true }, stdout: { isTTY: true }, stderr: { isTTY: true } }

test("the login notice is for a terminal session, not redirected input or output", () => {
  for (const stream of ["stdin", "stdout", "stderr"]) {
    expect(legacyLoginNotice([], { ...tty, [stream]: { isTTY: false } })).toBeUndefined()
  }
  expect(legacyLoginNotice([], tty)).toContain("omo login")
  expect(legacyLoginNotice(["--resume", "--", "--mode", "rpc", "-p"], tty)).toContain("omo login")
})

test("the login notice never accompanies machine output, metadata or a command", () => {
  for (const args of [
    ["--mode", "rpc"],
    ["--mode=json"],
    ["--json"],
    ["--json=true"],
    ["--internal-supervisor"],
    ["-p"],
    ["--print"],
    ["--hand"],
    ["--headless"],
    ["--help"],
    ["-h"],
    ["-v"],
    ["--version"],
    ["--export", "file"],
    ["--print-prompt-sizes"],
    ["--list-models"],
    ["--list-tips"],
    ["--quiet"],
    ["__device-service-bootstrap"],
    ["__kill-guard"],
    ["host", "status"],
    ["app-server"],
    ["loro-smoke"],
    ["ulw-loop"],
    ["daemon", "run"],
    ["thread", "list"],
    ["trust", "ensure"],
    ["account"],
    ["login"],
    ["logout"],
    ["whoami"],
    ["sync"],
    ["doctor"],
    ["remote", "attach"],
    ["setup"],
    ["update"],
    ["telemetry"],
    ["models", "discover"],
  ])
    expect(legacyLoginNotice(args, tty), args.join(" ")).toBeUndefined()
})
