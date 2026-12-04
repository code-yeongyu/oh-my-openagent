import { type ThreadToolName } from "../../contracts"
import { threadToolPermission } from "../../tools/local-permission"
import { threadSendPermission } from "../../tools/reply-permission"
import { type ThreadToolSurfaceOptions } from "../../tools/ports"

export function sessionPermission(name: ThreadToolName, options: ThreadToolSurfaceOptions) {
  if (name === "thread_send") return threadSendPermission(options)
  if (name === "thread_create")
    return (input: Record<string, unknown>) =>
      threadToolPermission(input.resume === true ? "thread_resume" : name, options)(input)
  return threadToolPermission(name, options)
}
