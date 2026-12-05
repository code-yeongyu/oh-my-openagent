import { expect, test } from "bun:test"
import { FakeExtensionAPI } from "../../test-support/fake-extension-api"
import { createClaimReceiptComponent } from "../components/claim-receipt"
import { createGitMasterAttributionComponent } from "../components/git-master"
import { createGithubCliReminderComponent } from "../components/github-cli-reminder"
import { createQuestionGatesComponent } from "../components/question-gates"
import { createTodoFanoutReminderComponent } from "../components/todo-fanout-reminder"
import { createUlwLoopComponent } from "../components/ulw-loop"
import { installMonitorTargetResolution } from "../components/thread/tools/monitor-target"
import { installRemoteWakeRefusal } from "./senpi-seams"
import type { OmoSenpiComponent } from "./types"

test("tool-specific registrations expose the same exact targets to the Senpi dispatcher", async () => {
  const registrations = (pi: FakeExtensionAPI) =>
    pi.handlers
      .filter(({ event }) => event === "tool_call" || event === "tool_result")
      .map(({ event, options }) => [event, options?.tools])
  const components: [OmoSenpiComponent, [string, string[]][]][] = [
    [createClaimReceiptComponent(), [["tool_call", ["task"]]]],
    [
      createGitMasterAttributionComponent(),
      [
        ["tool_call", ["read"]],
        ["tool_result", ["read"]],
      ],
    ],
    [createGithubCliReminderComponent(), [["tool_result", ["bash", "powershell", "eval"]]]],
    [createQuestionGatesComponent(), [["tool_call", ["ask_user_question", "request_user_input"]]]],
    [createTodoFanoutReminderComponent(), [["tool_result", ["todo"]]]],
    [createUlwLoopComponent(), [["tool_result", ["create_goal", "update_goal", "bash", "interactive_bash", "eval"]]]],
  ]
  for (const [component, expected] of components) {
    const pi = new FakeExtensionAPI()
    await component.register(pi, {
      config: { getFlag: (name) => pi.getFlag(name) },
      logger: { info() {}, warn() {}, error() {} },
    })
    expect({ component: component.name, hooks: registrations(pi) }).toEqual({
      component: component.name,
      hooks: expected,
    })
  }
  const pi = new FakeExtensionAPI()
  installMonitorTargetResolution(pi, async (target) => ({ kind: "target", target }))
  // The older host's refusal is a separate registration, but handles the same tool.
  installRemoteWakeRefusal({ on: pi.on.bind(pi) })
  expect(registrations(pi)).toEqual([
    ["tool_call", ["monitor"]],
    ["tool_call", ["monitor"]],
  ])
})
