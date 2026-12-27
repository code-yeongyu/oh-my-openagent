// What a fixture application saw, as it wrote it itself: one JSON object per line.
import { existsSync, readFileSync } from "node:fs"
import { until } from "./procs.ts"

export interface FixtureEvent {
  readonly kind: string
  readonly window?: string
  readonly value?: string
  readonly widget?: string
  readonly key?: string
  readonly x?: number
  readonly y?: number
  readonly centres?: Readonly<Record<string, readonly [number, number]>>
}

/** The complete lines of a log that may still be growing. */
export function parseEvents(text: string): FixtureEvent[] {
  const complete = text.slice(0, text.lastIndexOf("\n") + 1)
  return complete
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as FixtureEvent)
}

export class FixtureLog {
  constructor(readonly path: string) {}

  events(kind?: string, window?: string): FixtureEvent[] {
    const all = existsSync(this.path) ? parseEvents(readFileSync(this.path, "utf8")) : []
    return all.filter(
      (event) => (kind === undefined || event.kind === kind) && (window === undefined || event.window === window),
    )
  }

  count(kind: string, window?: string): number {
    return this.events(kind, window).length
  }

  /** The last text the window's entry held. */
  text(window: string): string {
    return this.events("text", window).at(-1)?.value ?? ""
  }

  async first(kind: string, window?: string): Promise<FixtureEvent> {
    await until(() => this.count(kind, window) > 0, `${this.path} to report ${kind}`)
    const [event] = this.events(kind, window)
    if (event === undefined) throw new Error(`${kind} vanished from ${this.path}`)
    return event
  }
}
