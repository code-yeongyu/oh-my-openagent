import type { ToolDefinition } from "@opencode-ai/plugin"
import type { OhMyOpenCodeConfig } from "../config"
import type { PluginContext } from "./types"
import {
  createSwarmCreateTool,
  createSwarmLaunchCrewTool,
  createSwarmRecordSpendTool,
  createSwarmStatusTool,
} from "../features/swarm/tools/captain-tools"
import {
  createDriveHistoryTool,
  createDriveReadTool,
  createDriveWriteTool,
  createIssueClaimTool,
  createIssueCreateTool,
  createIssueUpdateTool,
} from "../features/swarm/tools/board-tools"
import {
  createAskAnswerTool,
  createAskListTool,
  createRaiseLimitTool,
  createSendMessageTool,
  createVerifyTools,
} from "../features/swarm/tools/message-tools"
import {
  createSwarmCloudTools,
  createSwarmCodemodeBatchTool,
  createSwarmExecuteTool,
} from "../features/swarm/tools/execute-tools"
import { createWakeTools } from "../features/swarm/tools/wake-tools"

export function createSwarmToolsRecord(args: {
  readonly pluginConfig: OhMyOpenCodeConfig
  readonly ctx: PluginContext
}): Record<string, ToolDefinition> {
  const { pluginConfig, ctx } = args
  if (!pluginConfig.swarm?.enabled) return {}

  return {
    swarm_create: createSwarmCreateTool(pluginConfig, ctx),
    swarm_status: createSwarmStatusTool(pluginConfig, ctx),
    swarm_launch_crew: createSwarmLaunchCrewTool(pluginConfig, ctx),
    swarm_record_spend: createSwarmRecordSpendTool(pluginConfig, ctx),
    swarm_drive_write: createDriveWriteTool(pluginConfig, ctx),
    swarm_drive_read: createDriveReadTool(pluginConfig, ctx),
    swarm_drive_history: createDriveHistoryTool(pluginConfig, ctx),
    swarm_issue_create: createIssueCreateTool(pluginConfig, ctx),
    swarm_issue_claim: createIssueClaimTool(pluginConfig, ctx),
    swarm_issue_update: createIssueUpdateTool(pluginConfig, ctx),
    swarm_send_message: createSendMessageTool(pluginConfig, ctx),
    swarm_ask_list: createAskListTool(pluginConfig, ctx),
    swarm_ask_answer: createAskAnswerTool(pluginConfig, ctx),
    swarm_raise_limit: createRaiseLimitTool(pluginConfig, ctx),
    ...createVerifyTools(pluginConfig, ctx),
    swarm_execute: createSwarmExecuteTool(pluginConfig, ctx),
    swarm_codemode_batch: createSwarmCodemodeBatchTool(pluginConfig, ctx),
    ...createWakeTools(pluginConfig, ctx),
    ...createSwarmCloudTools(pluginConfig),
  }
}
