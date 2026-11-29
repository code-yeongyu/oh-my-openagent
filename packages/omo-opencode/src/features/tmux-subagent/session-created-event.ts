import { isRecord } from "@oh-my-opencode/utils"

export interface SessionCreatedEvent {
  type: string
  properties?: { info?: { id?: string; parentID?: string; title?: string } }
}
