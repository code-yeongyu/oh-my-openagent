import type { Timers } from "@oh-my-opencode/device-service-core/device-service"
import { createDeviceConnection } from "../../remote/device-connection"
import { createTopics, type TopicMembers } from "./core"

/**
 * The application-topic members (#16192) on a device-service connection of their own, as the topics runtime file
 * builds them: the connection devices.list and the endpoint calls open, never the remote client.
 */
export function personTopics(deps: { readonly version: string; readonly stateDir: string; readonly timers?: Timers }): {
  readonly members: TopicMembers
  readonly close: () => void
} {
  const connection = createDeviceConnection(deps)
  const members = createTopics(connection, deps)
  return {
    members,
    close: () => {
      members.close()
      connection.close()
    },
  }
}
