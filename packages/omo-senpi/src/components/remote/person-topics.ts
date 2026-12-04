import { createDeviceConnection } from "./device-connection"
import { createTopics, type TopicMembers } from "./topics"

/** The application-topic members (#16192) on a device connection of their own, as the topics runtime file builds them. */
export function personTopics(deps: { readonly version: string; readonly stateDir: string }): {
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
