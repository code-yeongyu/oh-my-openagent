import { configureSharedSubunitLogger } from "@oh-my-opencode/utils"
import { configurePromptDispatchRouteResolver } from "@oh-my-opencode/utils/prompt-async-gate/route-resolver"

import {
  isPreSendConnectionFailure,
  markLiveRouteUnavailable,
  resolveDispatchClient,
  tryResolveDispatchClientSync,
} from "./live-server-route"
import { log } from "./logger"

configureSharedSubunitLogger(log)
configurePromptDispatchRouteResolver({
  tryResolveDispatchClientSync,
  resolveDispatchClient,
  isPreSendConnectionFailure,
  markLiveRouteUnavailable,
})

export * from "@oh-my-opencode/utils/prompt-async-gate"
