import { describe, expect, test } from "bun:test"

import type { ThemeColor } from "@code-yeongyu/senpi"

import {
  renderTaskCallLines,
  renderTaskResultComponent,
  renderTaskResultLines,
  rendererVisibleWidth,
  statusThemeColor,
  taskCallLines,
  taskResultLines,
} from "./renderers"

const ANSI_THEME = {
  fg: (_color: ThemeColor, text: string) => `\u001b[33m${text}\u001b[0m`,
  italic: (text: string) => `\u001b[3m${text}\u001b[0m`,
}

const TERMINAL_CONTROL_PATTERN = /[\u0000-\u001f\u007f-\u009f]/u

function expectNoTerminalControls(value: string): void {
  expect(value).not.toMatch(TERMINAL_CONTROL_PATTERN)
}

describe("statusThemeColor", () => {
  test("#given terminal statuses #when mapped #then success/error/warning colors are chosen", () => {
    // then
    expect(statusThemeColor("completed")).toBe("success")
    expect(statusThemeColor("error")).toBe("error")
    expect(statusThemeColor("cancelled")).toBe("warning")
    expect(statusThemeColor("running")).toBe("accent")
    expect(statusThemeColor("lost")).toBe("error")
  })
})
describe("taskCallLines", () => {
  test("#given current spawn arguments #when rendered #then the plain row includes task, target, actual prompt, and mode", () => {
    // given
    const args = { prompt: "ship it", subagent_type: "builder", run_in_background: false }

    // when
    const lines = taskCallLines(args)

    // then
    expect(lines).toEqual(['task "ship it" foreground'])
  })

  test("#given a category spawn call #when rendered #then its current target prompt and mode stay stable through extraction", () => {
    // given
    const args = { prompt: "inspect task rendering", category: "quick", run_in_background: false }

    // when
    const lines = taskCallLines(args)

    // then
    expect(lines).toEqual(['task "inspect task rendering" foreground'])
  })

  test("#given a spawn call #when rendered #then target and mode are summarized", () => {
    // when
    const lines = taskCallLines({ prompt: "x", category: "quick", run_in_background: true })

    // then
    expect(lines.join(" ")).not.toContain("quick")
    expect(lines.join(" ")).toContain("background")
  })

  test("#given a spawn call without a target #when rendered #then it falls back to a generic task label", () => {
    // when
    const lines = taskCallLines({ prompt: "more" })

    // then
    expect(lines.join(" ")).toContain("task")
  })

  test("#given a long multiline Korean and English prompt #when rendered #then the actual prompt is normalized and width-safe", () => {
    // given
    const prompt = [
      "실제 프롬프트 첫 줄입니다.",
      "Second line is deliberately long enough to require a concise terminal excerpt.",
    ].join("\n")

    // when
    const [line = ""] = taskCallLines({ prompt, category: "architect", run_in_background: true })

    // then
    expect(line).toContain("실제 프롬프트")
    expect(line).toContain("Second line")
    expect(line).not.toContain("\n")
    expect(line).toContain("...")
    expect(rendererVisibleWidth(line)).toBeLessThanOrEqual(100)
  })

  test("#given a task_summary #when rendered #then the summary replaces the truncated prompt excerpt", () => {
    // given
    const args = {
      prompt: "TASK: A very long internal delegation prompt that the user should not have to read in the call row.",
      task_summary: "Audit the task tool boundary",
      category: "quick",
      run_in_background: false,
    }

    // when
    const lines = taskCallLines(args)

    // then
    expect(lines).toEqual(['task "Audit the task tool boundary" foreground'])
  })

  test("#given a task_summary #when rendered width-bounded #then the summary replaces the prompt excerpt", () => {
    // given
    const args = {
      prompt: "TASK: A very long internal delegation prompt that the user should not have to read in the call row.",
      task_summary: "Audit the task tool boundary",
      run_in_background: true,
    }

    // when
    const [line = ""] = renderTaskCallLines(args, ANSI_THEME, 100)

    // then
    expect(line).toContain("Audit the task tool boundary")
    expect(line).not.toContain("internal delegation")
  })

  test("#given a long Korean prompt #when excerpted #then truncation backs up to a word boundary", () => {
    // given
    const sentence = "한국어로 긴 작업 지시를 작성하고 여러 줄의 혼합 폭 텍스트를 확인하세요."
    const prompt = `${sentence} ${sentence}`

    // when
    const [line = ""] = taskCallLines({ prompt, category: "missing-cat", run_in_background: false })

    // then
    expect(line).toContain('"한국어로 긴 작업 지시를')
    expect(line).toContain("...")
    expect(line).not.toContain("한국...")
    expect(rendererVisibleWidth(line)).toBeLessThanOrEqual(100)
  })
})

describe("taskResultLines", () => {
  test.each([
    ["resolved downgrade", "luna-fast", "priority", "luna", "standard", true],
    ["unchanged alias downgrade", "luna-fast", "priority", "luna-fast", "standard", true],
    ["raw pin downgrade", undefined, undefined, "luna", "standard", true],
    ["priority honoured", "luna-fast", "priority", "luna", "priority", false],
    ["unknown effective tier", "luna-fast", "priority", "luna", undefined, false],
    ["ordinary standard SKU", "luna", "standard", "luna", "standard", false],
    ["unpaired fast SKU", "composer-fast", "standard", "composer-fast", "standard", false],
    ["unrelated effective model", "luna-fast", "priority", "other", "standard", false],
  ] as const)(
    "priority tier rendering: %s",
    (_label, resolvedId, resolvedTier, effectiveId, effectiveTier, downgrade) => {
      // given
      const details = {
        task_id: "st_tier",
        mode: "spawn" as const,
        status: "completed",
        model: "vendor/luna-fast",
        resolved_model:
          resolvedId === undefined
            ? undefined
            : {
                provider: "vendor",
                model_id: resolvedId,
                display: resolvedId,
                source: "explicit" as const,
                service_tier: resolvedTier,
              },
        effective_model: {
          provider: "vendor",
          model_id: effectiveId,
          display: effectiveId,
          source: "explicit" as const,
          service_tier: effectiveTier,
        },
      }
      // when
      const plain = taskResultLines(details)
      const rendered = renderTaskResultComponent(details, ANSI_THEME).render(80)
      // then
      const expected = `task model:vendor/${resolvedId ?? "luna-fast"}${downgrade ? " tier:standard" : ""} completed id:st_tier`
      expect(plain).toEqual([expected])
      expect(rendered.map((line) => Bun.stripANSI(line))).toEqual([expected])
      for (const line of rendered) expect(rendererVisibleWidth(line)).toBeLessThanOrEqual(80)
    },
  )

  test("#given aggregate item details #when rendered #then each item receives its own ordered result line", () => {
    // given
    const details = {
      task_id: "st_batch_1",
      status: "error",
      mode: "spawn" as const,
      items: [
        { task_id: "st_batch_1", name: "alpha", status: "completed" },
        { task_id: "", name: "beta", status: "error", error_message: "depth limit" },
        { task_id: "st_batch_3", name: "gamma", status: "pending", queue_position: 2 },
        { task_id: "st_batch_4", name: "st_batch_4", nickname: "Rhea", subagent_type: "explore", status: "running" },
      ],
    }

    // when
    const lines = taskResultLines(details)
    const themedLines = renderTaskResultLines(details, ANSI_THEME)
    const compactLines = renderTaskResultComponent(details, ANSI_THEME).render(72).map(Bun.stripANSI)

    // then
    expect(lines).toHaveLength(4)
    expect(themedLines).toHaveLength(4)
    expect(compactLines).toHaveLength(4)
    expect(lines[0]).toContain("alpha")
    expect(lines[0]).toContain("completed")
    expect(lines[1]).toContain("beta")
    expect(lines[1]).toContain("depth limit")
    expect(lines[2]).toContain("gamma")
    expect(lines[2]).toContain("queue:2")
    expect(lines[3]).not.toContain("item")
    expect(lines[3]).not.toContain("name:st_batch_4")
    expect(lines[3]).toContain("Rhea id:st_batch_4 agent:explore running")
    expect(compactLines[1]).toContain("error:depth limit")
    for (const line of compactLines) expect(rendererVisibleWidth(line)).toBeLessThanOrEqual(72)
  })

  test("#given a result detail #when rendered #then task_id and status appear", () => {
    // when
    const lines = taskResultLines({ task_id: "st_0000000b", status: "completed", mode: "spawn" })

    // then
    expect(lines.join(" ")).toContain("st_0000000b")
    expect(lines.join(" ")).toContain("completed")
  })

  test("#given nicknamed single and batch spawns #when rendered #then only the routing token is marked as an id", () => {
    // given
    const single = {
      task_id: "st_single",
      name: "canonical-single",
      nickname: "Selene the Second",
      status: "running",
      mode: "spawn" as const,
      subagent_type: "explore",
      model: "chatgpt-subscription/gpt-6-luna",
      run_in_background: true,
    }
    const batch = {
      task_id: "st_batch",
      status: "running",
      mode: "spawn" as const,
      items: [{ task_id: "st_batch_item", name: "canonical-item", nickname: "Helios", status: "pending" }],
    }

    // when
    const singleLine = taskResultLines(single)[0] ?? ""
    const [compact] = renderTaskResultComponent(single, ANSI_THEME).render(90)
    const batchLines = taskResultLines(batch)

    // then
    expect(singleLine).toContain(" Selene the Second id:st_single")
    expect(compact).toContain(" Selene the Second")
    expect(compact).toContain("id:st_single")
    expect(compact.indexOf("Selene the Second")).toBeLessThan(compact.indexOf("id:st_single"))
    expect(batchLines).toHaveLength(1)
    expect(batchLines[0]).toContain("name:canonical-item")
    expect(batchLines[0]).toContain("Helios id:st_batch_item")
    expect(batchLines[0].split(" ")).not.toContain("item")
    expect(batchLines[0]).not.toContain("id:st_batch ")
    for (const [detail, id] of [[single, "id:st_single"], [batch, "id:st_batch_item"]] as const) {
      const [exactFit] = renderTaskResultComponent(detail, ANSI_THEME).render(id.length)
      expect(Bun.stripANSI(exactFit ?? "")).toBe(id)
    }
  })

  test("#given a compact batch row with a wide Unicode nickname #when rendered #then identity survives before clipped details", () => {
    // given
    const details = {
      task_id: "st_batch",
      status: "error",
      mode: "spawn" as const,
      items: [
        {
          task_id: "st_01a2172b",
          name: "st_01a2172b",
          nickname: "界Rhea",
          subagent_type: "explore",
          status: "running",
          error_message: "depth limit after nested delegation",
        },
      ],
    }

    // when
    const [rendered = ""] = renderTaskResultComponent(details, ANSI_THEME).render(40)
    const line = Bun.stripANSI(rendered)

    // then
    expect(line).toContain("界Rhea")
    expect(line).toContain("id:st_01a2172b")
    expect(line.indexOf("界Rhea")).toBeLessThan(line.indexOf("id:st_01a2172b"))
    expect(line).toContain("running")
    expect(rendererVisibleWidth(rendered)).toBeLessThanOrEqual(40)
  })

  test("#given resolved category metadata #when rendered #then target, provider, display, nonduplicate reasoning, mode, status, id, and queue context appear", () => {
    // given
    const details = {
      task_id: "st_0000000c",
      status: "pending",
      mode: "spawn" as const,
      category: "unspecified-low",
      model: "openai/gpt-5.6-sol",
      resolved_model: {
        provider: "openai",
        model_id: "gpt-5.6-sol",
        display: "GPT-5.6 Sol",
        variant: "xhigh",
        reasoning_effort: "xhigh",
        source: "category" as const,
      },
      run_in_background: true,
      queue_position: 3,
      reason: "provider capacity",
    }

    // when
    const row = taskResultLines(details).join(" ")

    // then
    expect(row).toContain("category:unspecified-low(openai/gpt-5.6-sol:xhigh)")
    expect(row.match(/xhigh/gu)).toHaveLength(1)
    expect(row).toContain("background")
    expect(row).toContain("pending")
    expect(row).toContain("id:st_0000000c")
    expect(row).toContain("queue:3")
    expect(row).toContain("reason:provider capacity")
  })

  test("#given both reasoning effort and variant #when rendered #then effort wins", () => {
    // given
    const details = {
      task_id: "st_0000000c",
      status: "pending",
      mode: "spawn" as const,
      category: "unspecified-low",
      resolved_model: {
        provider: "openai",
        model_id: "gpt-5.6-sol",
        display: "GPT-5.6 Sol",
        reasoning_effort: "xhigh",
        variant: "sol",
        source: "category" as const,
      },
    }

    // when
    const row = taskResultLines(details).join(" ")

    // then
    expect(row).toContain("category:unspecified-low(openai/gpt-5.6-sol:xhigh)")
    expect(row).not.toContain(":sol")
  })

  test("#given resolved category metadata with reasoning effort only #when rendered #then the reasoning effort is shown", () => {
    // given
    const details = {
      task_id: "st_0000000c",
      status: "pending",
      mode: "spawn" as const,
      category: "unspecified-low",
      resolved_model: {
        provider: "openai",
        model_id: "gpt-5.6-sol",
        display: "GPT-5.6 Sol",
        reasoning_effort: "xhigh",
        source: "category" as const,
      },
    }

    // when
    const row = taskResultLines(details).join(" ")

    // then
    expect(row).toContain("category:unspecified-low(openai/gpt-5.6-sol:xhigh)")
  })

  test("#given resolved category metadata without effort or variant #when rendered #then the model is shown without a suffix", () => {
    // given
    const details = {
      task_id: "st_0000000c",
      status: "pending",
      mode: "spawn" as const,
      category: "unspecified-low",
      resolved_model: {
        provider: "openai",
        model_id: "gpt-5.6-sol",
        display: "GPT-5.6 Sol",
        source: "category" as const,
      },
    }

    // when
    const row = taskResultLines(details).join(" ")

    // then
    expect(row).toContain("category:unspecified-low(openai/gpt-5.6-sol)")
    expect(row).not.toContain(":xhigh")
    expect(row).not.toContain(":sol")
  })

  test("#given a legacy explicit model result #when rendered #then raw model fallback is useful without empty labels", () => {
    // when
    const row = taskResultLines({
      task_id: "st_0000000d",
      status: "completed",
      mode: "spawn",
      subagent_type: "plan-reviewer",
      model: "openai/manual",
      run_in_background: false,
    }).join(" ")

    // then
    expect(row).toContain("agent:plan-reviewer(openai/manual)")
    expect(row).toContain("foreground")
    expect(row).not.toContain("prompt:")
    expect(row).not.toContain("reason:")
    expect(row).not.toContain("[object Object]")
  })

  test("#given a persisted display already prefixed by the provider #when full and compact rows render #then the provider is not duplicated", () => {
    // given
    const details = {
      task_id: "st_0000000e",
      status: "pending",
      mode: "spawn" as const,
      category: "unspecified-low",
      resolved_model: {
        provider: "openai",
        model_id: "gpt-5.6-sol",
        display: "OpenAI GPT-5.6 SOL",
        reasoning_effort: "xhigh",
        source: "category" as const,
      },
      run_in_background: true,
    }

    // when
    const plain = taskResultLines(details).join(" ")
    const compact = renderTaskResultComponent(details, ANSI_THEME).render(96).join(" ")

    // then
    expect(plain).toContain("category:unspecified-low(openai/gpt-5.6-sol:xhigh)")
    expect(compact).toContain("category:unspecified-low(openai/gpt-5.6-sol:xhigh)")
  })

  test("#given resolved category context #when the real result component renders at width 80 #then provider, model, and reasoning stay visible within bounds", () => {
    // given
    const details = {
      task_id: "st_0000000e",
      status: "pending",
      mode: "spawn" as const,
      category: "unspecified-low",
      resolved_model: {
        provider: "openai",
        model_id: "gpt-5.6-sol",
        display: "GPT-5.6 Sol",
        reasoning_effort: "xhigh",
        source: "category" as const,
      },
      run_in_background: true,
      queue_position: 12,
      reason: "긴 대기열 사유입니다. Provider capacity is constrained for this request.",
    }

    // when
    const rendered = renderTaskResultComponent(details, ANSI_THEME).render(80)

    // then
    expect(rendered.join(" ")).toContain("category:unspecified-low(openai/gpt-5.6-sol:xhigh)")
    for (const line of rendered) expect(rendererVisibleWidth(line)).toBeLessThanOrEqual(80)
  })

  test("#given two recorded fallback attempts #when full and compact rows render #then canonical model and fallback count remain visible", () => {
    // given
    const details = {
      task_id: "st_0000000f",
      status: "completed",
      mode: "spawn" as const,
      category: "quick",
      resolved_model: {
        provider: "chatgpt-subscription",
        model_id: "gpt-5.6-luna-fast",
        display: "gpt-5.6-luna-fast",
        reasoning_effort: "high",
        source: "category" as const,
      },
      fallback_attempts: [
        {
          provider: "kimi-coding",
          model_id: "kimi-for-coding-highspeed",
          display: "kimi-for-coding-highspeed",
          source: "category" as const,
        },
        {
          provider: "chatgpt-subscription",
          model_id: "gpt-5.6-luna-fast",
          display: "gpt-5.6-luna-fast",
          reasoning_effort: "high",
          source: "category" as const,
        },
      ],
      run_in_background: false,
    }

    // when
    const plain = taskResultLines(details).join(" ")
    const compact = renderTaskResultComponent(details, ANSI_THEME).render(120).join(" ")

    // then
    for (const row of [plain, compact]) {
      expect(row).toContain("category:quick(chatgpt-subscription/gpt-5.6-luna-fast:high)")
      expect(row).toContain("fallback:2")
    }
    expect(rendererVisibleWidth(compact)).toBeLessThanOrEqual(120)
  })
})

describe("renderer grammar", () => {
  test("#given injected ANSI in task call and result fields #when themed #then injected controls are removed while trusted theme ANSI remains", () => {
    // given
    const callArgs = {
      prompt: "검토 \u001b[31m빨강\u001b[0m 완료",
      category: "quick\u001b[2J",
      run_in_background: false,
    }
    const resultDetails = {
      task_id: "st_\u001b]8;;https://example.com\u0007링크\u001b]8;;\u0007",
      status: "completed\u0007",
      mode: "spawn" as const,
      reason: "정상\u007f 종료",
      run_in_background: true,
    }

    // when
    const call = renderTaskCallLines(callArgs, ANSI_THEME).join(" ")
    const result = renderTaskResultLines(resultDetails, ANSI_THEME).join(" ")
    const plain = [...taskCallLines(callArgs), ...taskResultLines(resultDetails)].join(" ")

    // then
    expect(call).toContain("\u001b[3mforeground\u001b[0m")
    expect(result).toContain("\u001b[3mbackground\u001b[0m")
    expect(call).not.toContain("\u001b[31m")
    expect(call).not.toContain("\u001b[2J")
    expect(result).not.toContain("https://example.com")
    expectNoTerminalControls(plain)
  })
})
