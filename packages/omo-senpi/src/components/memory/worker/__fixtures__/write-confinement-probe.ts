// Loads the reflection child's write confinement extension the way senpi does, in a process of its own, and prints
// what it answers for each request: the policy decision, or the tool_call result on a host without the filesystem
// policy API.

type ProbeRequest = { readonly operation: "read" | "enumerate" | "write"; readonly canonicalPath: string; readonly toolName: string }
type Policy = { check(request: ProbeRequest): { allow: boolean; reason?: string } | Promise<{ allow: boolean; reason?: string }> }
type ToolCallHandler = (event: { toolName: string; input: Record<string, unknown> }) => unknown

const [extensionPath, host, requestsJson] = process.argv.slice(2)
if (extensionPath === undefined || (host !== "policy" && host !== "legacy") || requestsJson === undefined) {
  throw new Error("usage: write-confinement-probe <extension> <policy|legacy> <requests-json>")
}
const requests = JSON.parse(requestsJson) as ProbeRequest[]
const policies: Policy[] = []
const handlers: ToolCallHandler[] = []
const pi = {
  on(event: string, handler: ToolCallHandler) {
    if (event === "tool_call") handlers.push(handler)
  },
  ...(host === "policy"
    ? {
        registerFilesystemPolicy(policy: Policy) {
          policies.push(policy)
          return { applied: true, entryPruning: true }
        },
      }
    : {}),
}
const confine = (await import(extensionPath)).default as (api: typeof pi) => void
confine(pi)
const answers = []
for (const request of requests) {
  if (host === "policy") answers.push(await policies[0]?.check(request))
  else answers.push(handlers[0]?.({ toolName: request.toolName, input: { path: request.canonicalPath } }) ?? null)
}
process.stdout.write(`${JSON.stringify({ policies: policies.length, handlers: handlers.length, answers })}\n`)

export {}
