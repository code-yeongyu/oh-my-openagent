// DesktopService-backed computer engine: the REAL host stack
// (@oh-my-opencode/senpi-desktop-service: engine child lifecycle, hello ABI
// check, session.open, stop-path latch) behind ComputerEnginePort.
// Opt-in via deps.protocol="service" / OMO_PORT_COMPUTER_PROTOCOL=service.
// Verified manually against the built senpi-desktop-engine binary
// (open -> wayland caps; see evidence). Default remains the port-shaped
// RpcComputerEngine so existing fake-engine tests keep their wire contract.
import {
  LocalEngineLocator,
  UNAVAILABLE_ENGINE_REASON,
  type ComputerAction,
  type ComputerEnginePort,
  type ComputerProbe,
  type ComputerRunResult,
} from "./computer-use.ts"

export interface DesktopServiceLike {
  open(params: Record<string, unknown>): Promise<unknown>
  call(method: string, params: unknown): Promise<unknown>
  close(): Promise<void>
}

export type DesktopServiceFactory = (enginePath: string) => DesktopServiceLike | Promise<DesktopServiceLike>

export interface ServiceEngineOptions {
  locator?: ComputerEnginePort
  serviceFactory?: DesktopServiceFactory
  env?: NodeJS.ProcessEnv
}

async function defaultServiceFactory(enginePath: string): Promise<DesktopServiceLike> {
  const mod = await import("@oh-my-opencode/senpi-desktop-service")
  return new mod.DesktopService({
    createChild: mod.engineChildFactory(enginePath),
    fullAccess: () => true,
  }) as unknown as DesktopServiceLike
}

function verbOf(action: ComputerAction): string {
  if (typeof action === "string") return action
  return String(action.method ?? action.action ?? action.type ?? action.name ?? action.operation ?? action.verb ?? "")
}

function restOf(action: ComputerAction): Record<string, unknown> {
  if (typeof action === "string") return {}
  const { method: _m, action: _a, type: _t, name: _n, operation: _o, verb: _v, ...rest } = action
  return rest
}

export class ServiceComputerEngine implements ComputerEnginePort {
  private readonly locator: ComputerEnginePort
  private service: DesktopServiceLike | undefined
  private servicePromise: Promise<DesktopServiceLike> | undefined

  constructor(private readonly opts: ServiceEngineOptions = {}) {
    this.locator = opts.locator ?? new LocalEngineLocator()
  }

  async probe(): Promise<ComputerProbe> {
    return this.locator.probe()
  }

  private async ensureService(enginePath: string): Promise<DesktopServiceLike> {
    this.servicePromise ??= (async () => {
      const factory = this.opts.serviceFactory ?? defaultServiceFactory
      const svc = await factory(enginePath)
      await svc.open({})
      this.service = svc
      return svc
    })()
    return this.servicePromise
  }

  async run(action: ComputerAction): Promise<ComputerRunResult> {
    const probe = await this.probe()
    if (!probe.available || !probe.path) return { ok: false, error: UNAVAILABLE_ENGINE_REASON }
    let svc: DesktopServiceLike
    try {
      svc = await this.ensureService(probe.path)
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
    const verb = verbOf(action).toLowerCase()
    const rest = restOf(action)
    try {
      switch (verb) {
        case "capabilities":
        case "probe":
          return { ok: true, output: await svc.call("capabilities", {}) }
        case "screenshot":
        case "capture": {
          const windows = (await svc.call("windows", {})) as Array<Record<string, unknown>>
          const first = Array.isArray(windows) ? windows[0] : undefined
          if (!first?.["id"]) return { ok: false, error: "no windows available from engine service" }
          const out = await svc.call("capture", {
            excludeWindowTitles: [], crosshair: { x: 0, y: 0 }, cursor: false, ...rest,
            target: String(first["id"]), caps: (rest["caps"] as unknown) ?? null,
          })
          return { ok: true, output: out }
        }
        case "observe":
          return { ok: true, output: await svc.call("observe", { ...rest }) }
        case "click":
        case "typeText":
        case "keyChord":
        case "moveMouse":
        case "scroll":
          return { ok: true, output: await svc.call(verb, { ...rest }) }
        default:
          return { ok: false, error: `unsupported service-engine action: ${verb || "(empty)"}` }
      }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  async stop(): Promise<void> {
    if (this.service) {
      try { await this.service.call("stopPath.stop", {}) } catch { /* best-effort */ }
      try { await this.service.close() } catch { /* best-effort */ }
      this.service = undefined
      this.servicePromise = undefined
    }
  }

  async resume(): Promise<void> {
    this.servicePromise = undefined
    this.service = undefined
  }
}
