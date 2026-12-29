import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { PROMPT_APPEND_MAX_BYTES } from "./prompt-append-read"
import { promptAppendFailureMessage, promptAppendScope, resolvePromptAppend } from "./prompt-append"

describe("resolvePromptAppend", () => {
  const fixtureRoot = join(tmpdir(), `senpi-prompt-append-${Date.now()}`)
  const homeDir = join(fixtureRoot, "home")
  const projectDir = join(fixtureRoot, "project")

  beforeAll(() => {
    mkdirSync(projectDir, { recursive: true })
    mkdirSync(join(homeDir, ".omo", "prompts"), { recursive: true })
    writeFileSync(join(projectDir, "relative.md"), "relative-content", "utf8")
    writeFileSync(join(homeDir, ".omo", "prompts", "persona.md"), "home-content", "utf8")
    writeFileSync(join(fixtureRoot, "outside.md"), "outside-content", "utf8")
    mkdirSync(join(projectDir, "directory.md"), { recursive: true })
    mkdirSync(join(homeDir, ".omo", "agent"), { recursive: true })
    writeFileSync(join(homeDir, ".omo", "agent", "auth.json"), "engine-credentials", "utf8")
    writeFileSync(join(projectDir, "large.md"), "x".repeat(PROMPT_APPEND_MAX_BYTES + 1), "utf8")
  })

  test("#given a project-layer value pointing into ~/.omo #when resolving #then the path is rejected", () => {
    // given
    const value = "file://~/.omo/prompts/persona.md"

    // when
    const resolved = resolvePromptAppend(value, { projectDir, homeDir, scope: "project" })

    // then
    expect(resolved).toEqual({
      ok: false,
      reason: "path_rejected",
      targetPath: join(homeDir, ".omo", "prompts", "persona.md"),
    })
  })

  test("#given a project-layer value inside the project #when resolving #then the file content is returned", () => {
    // given / when
    const resolved = resolvePromptAppend("file://./relative.md", { projectDir, homeDir, scope: "project" })

    // then
    expect(resolved).toEqual({ ok: true, value: "relative-content" })
  })

  test("#given a user-layer value pointing at the engine's agent directory #when resolving #then the path is rejected", () => {
    // given
    const value = "file://~/.omo/agent/auth.json"

    // when
    const resolved = resolvePromptAppend(value, { projectDir, homeDir, scope: "user" })

    // then
    expect(resolved).toEqual({
      ok: false,
      reason: "path_rejected",
      targetPath: join(homeDir, ".omo", "agent", "auth.json"),
    })
  })

  test.skipIf(process.platform !== "win32")(
    "#given a user-layer value written with Windows separators into the engine's agent directory #when resolving #then the path is rejected",
    () => {
      // given
      const value = "file://~\\.omo\\agent\\auth.json"

      // when
      const resolved = resolvePromptAppend(value, { projectDir, homeDir, scope: "user" })

      // then
      expect(resolved).toEqual({
        ok: false,
        reason: "path_rejected",
        targetPath: join(homeDir, ".omo", "agent", "auth.json"),
      })
    },
  )

  test.skipIf(process.platform === "win32")(
    "#given a FIFO in the project #when resolving #then it is refused without blocking the config load",
    () => {
      // given
      const fifo = join(projectDir, "append.fifo")
      execFileSync("mkfifo", [fifo])

      // when
      const resolved = resolvePromptAppend("file://./append.fifo", { projectDir, homeDir, scope: "user" })

      // then
      expect(resolved).toEqual({ ok: false, reason: "unreadable_file", targetPath: fifo })
    },
  )

  test("#given a file larger than the append limit #when resolving #then it is refused as too large", () => {
    // given / when
    const resolved = resolvePromptAppend("file://./large.md", { projectDir, homeDir, scope: "user" })

    // then
    expect(resolved).toEqual({ ok: false, reason: "too_large", targetPath: join(projectDir, "large.md") })
  })

  afterAll(() => {
    rmSync(fixtureRoot, { recursive: true, force: true })
  })

  test("#given literal text #when resolving #then the text is returned unchanged", () => {
    // given
    const value = "Prefer the smallest correct change."

    // when
    const resolved = resolvePromptAppend(value, { projectDir, homeDir, scope: "user" })

    // then
    expect(resolved).toEqual({ ok: true, value })
  })

  test("#given an absolute file URI #when resolving #then the file content is returned", () => {
    // given
    const value = `file://${join(projectDir, "relative.md")}`

    // when
    const resolved = resolvePromptAppend(value, { projectDir, homeDir, scope: "user" })

    // then
    expect(resolved).toEqual({ ok: true, value: "relative-content" })
  })

  test("#given a project-relative file URI #when resolving #then the path resolves against the project directory", () => {
    // given
    const value = "file://./relative.md"

    // when
    const resolved = resolvePromptAppend(value, { projectDir, homeDir, scope: "user" })

    // then
    expect(resolved).toEqual({ ok: true, value: "relative-content" })
  })

  test("#given a home-relative file URI #when resolving #then the path resolves against the home directory", () => {
    // given
    const value = "file://~/.omo/prompts/persona.md"

    // when
    const resolved = resolvePromptAppend(value, { projectDir, homeDir, scope: "user" })

    // then
    expect(resolved).toEqual({ ok: true, value: "home-content" })
  })

  test("#given a file URI outside the project and allowed home roots #when resolving #then the failure names a rejected path", () => {
    // given
    const value = `file://${join(fixtureRoot, "outside.md")}`

    // when
    const resolved = resolvePromptAppend(value, { projectDir, homeDir, scope: "user" })

    // then
    expect(resolved).toEqual({
      ok: false,
      reason: "path_rejected",
      targetPath: join(fixtureRoot, "outside.md"),
    })
  })

  test("#given a missing file #when resolving #then the failure names the missing file", () => {
    // given
    const value = "file://./missing.md"

    // when
    const resolved = resolvePromptAppend(value, { projectDir, homeDir, scope: "user" })

    // then
    expect(resolved).toEqual({
      ok: false,
      reason: "missing_file",
      targetPath: join(projectDir, "missing.md"),
    })
  })

  test("#given a path that cannot be read as a file #when resolving #then the failure names an unreadable file", () => {
    // given
    const value = "file://./directory.md"

    // when
    const resolved = resolvePromptAppend(value, { projectDir, homeDir, scope: "user" })

    // then
    expect(resolved).toEqual({
      ok: false,
      reason: "unreadable_file",
      targetPath: join(projectDir, "directory.md"),
    })
  })

  test("#given invalid percent-encoding #when resolving #then the failure names a malformed URI", () => {
    // given
    const value = "file://bad%ZZ"

    // when
    const resolved = resolvePromptAppend(value, { projectDir, homeDir, scope: "user" })

    // then
    expect(resolved).toEqual({ ok: false, reason: "malformed_uri" })
  })

  test("#given a failure #when the diagnostic message is composed #then it names the agent, the value and the reason", () => {
    // given / when
    const message = promptAppendFailureMessage(
      "explore",
      "file://./missing.md",
      "missing_file",
      "/tmp/project/missing.md",
    )

    // then
    expect(message).toContain("agents.explore.prompt_append")
    expect(message).toContain("file://./missing.md")
    expect(message).toContain("file does not exist")
    expect(message).toContain("/tmp/project/missing.md")
  })
})

describe("promptAppendScope", () => {
  const value = "file://~/.omo/prompts/persona.md"
  const user = {
    config: { agents: { explore: { prompt_append: value } } },
    source: { path: "user", loaded: true, scope: "user" as const },
  }

  test("#given a value only the user config carries #when scoped #then it is a user value", () => {
    expect(promptAppendScope([user], "explore", value)).toBe("user")
  })

  test("#given a project layer that carries the same value in a harness block #when scoped #then it is a project value", () => {
    // given
    const project = {
      config: { "[senpi]": { agents: { explore: { prompt_append: value } } } },
      source: { path: "project", loaded: true, scope: "project" as const },
    }

    // when / then
    expect(promptAppendScope([user, project], "explore", value)).toBe("project")
  })

  test("#given a value no layer carries #when scoped #then it is a project value", () => {
    expect(promptAppendScope([], "explore", value)).toBe("project")
  })
})
