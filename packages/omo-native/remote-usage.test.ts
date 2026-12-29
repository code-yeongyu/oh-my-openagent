import { describe, expect, test } from "bun:test"
import { parseSession, type SessionVerb } from "./remote-session-args"
import { REMOTE_USAGE, verbUsage } from "./remote-usage"

describe("remote CLI usage flag parity", () => {
  const cases: readonly {
    readonly verb: SessionVerb
    readonly sampleArgs: readonly string[]
    readonly flags: readonly string[]
  }[] = [
    {
      verb: "open",
      sampleArgs: [
        "dev-a",
        "--project",
        "/repo",
        "--model",
        "openai/gpt-5",
        "--thinking",
        "high",
        "--permission-preset",
        "full-access",
        "--worktree",
        "--branch",
        "feat",
        "--base",
        "main",
        "--prompt",
        "hi",
        "--steer",
      ],
      flags: [
        "--project",
        "--model",
        "--thinking",
        "--permission-preset",
        "--worktree",
        "--branch",
        "--base",
        "--prompt",
        "--steer",
        "--follow-up",
      ],
    },
    {
      verb: "send",
      sampleArgs: ["dev-a/sess-1", "hello", "--follow-up", "--no-wait", "--timeout", "30"],
      flags: ["--steer", "--follow-up", "--no-wait", "--timeout"],
    },
    {
      verb: "close",
      sampleArgs: ["dev-a/sess-1", "--graceful", "--wait-ms", "5000"],
      flags: ["--force", "--graceful", "--wait-ms"],
    },
  ]

  for (const { verb, sampleArgs, flags } of cases) {
    test(`#given omo remote ${verb} #when its accepted flags are checked #then every flag is documented in verbUsage and REMOTE_USAGE`, () => {
      expect(() => parseSession(verb, sampleArgs)).not.toThrow()
      const usage = verbUsage(verb)
      for (const flag of flags) {
        expect(usage).toContain(flag)
        expect(REMOTE_USAGE).toContain(flag)
      }
    })
  }
})
