import type { RpcProtocolClient } from "./protocol-client"

/** senpi capability: a single-session `--mode rpc` process accepts `set_retry_fallback` before its first turn. */
const RETRY_FALLBACK_COMMAND_CAPABILITY = "retry_fallback_command"
const STARTUP_SAMPLE_MS = 250
const STARTUP_PROGRESS_EPSILON_S = 0.02

export interface StartupBounds {
  readonly stallMs: number
  readonly cpuCapS: number
  readonly outerBoundMs: number
  readonly readCpuSeconds: (pid: number) => number | null
}

// Races the engine's first answer against its boot's progress. Resolves with the answer, or with a startup failure
// that names the bound that ended the wait.
export async function withStartupProgress<T>(
  work: Promise<T>,
  pid: number | undefined,
  bounds: StartupBounds,
  expired: AbortController,
): Promise<T | { readonly startup: string }> {
  let sampler: ReturnType<typeof setInterval> | undefined
  let outer: ReturnType<typeof setTimeout> | undefined
  const bounded = new Promise<{ readonly startup: string }>((resolve) => {
    const fail = (startup: string) => {
      expired.abort()
      resolve({ startup })
    }
    outer = setTimeout(
      () => fail(`no answer within the ${bounds.outerBoundMs} ms startup outer bound`),
      bounds.outerBoundMs,
    )
    if (pid === undefined) return
    let lastCpu = -1
    let lastAdvance = Date.now()
    sampler = setInterval(() => {
      const cpu = bounds.readCpuSeconds(pid)
      if (cpu === null) return
      if (cpu > bounds.cpuCapS) {
        fail(
          `the engine used ${cpu.toFixed(1)} s of CPU starting up without answering, over the ${bounds.cpuCapS} s cap`,
        )
      } else if (cpu >= lastCpu + STARTUP_PROGRESS_EPSILON_S) {
        lastCpu = cpu
        lastAdvance = Date.now()
      } else if (Date.now() - lastAdvance >= bounds.stallMs) {
        fail(`the engine made no CPU progress for ${Math.round((Date.now() - lastAdvance) / 1000)} s before answering`)
      }
    }, STARTUP_SAMPLE_MS)
  })
  try {
    return await Promise.race([work, bounded])
  } finally {
    clearInterval(sampler)
    clearTimeout(outer)
  }
}

export async function withDeadline<T>(work: Promise<T>, ms: number, expired: AbortController): Promise<T | "timeout"> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => {
      expired.abort()
      resolve("timeout")
    }, ms)
  })
  try {
    return await Promise.race([work, deadline])
  } finally {
    clearTimeout(timer)
  }
}

export async function engineAcceptsFallbackChain(client: RpcProtocolClient): Promise<boolean> {
  const response = await client.send({ type: "get_protocol_info" })
  if (!response.success || response.command !== "get_protocol_info") return false
  const data: unknown = response.data
  const capabilities: unknown =
    typeof data === "object" && data !== null ? Reflect.get(data, "capabilities") : undefined
  return Array.isArray(capabilities) && capabilities.includes(RETRY_FALLBACK_COMMAND_CAPABILITY)
}
