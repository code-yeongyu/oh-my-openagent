import type { HostClient } from "../kernel/host-types.ts"

export interface FakeHost extends HostClient {
  prompts: Array<{ sessionID: string; body: Record<string, unknown> }>
  aborts: string[]
}

export function createFakeHost(): FakeHost {
  const prompts: FakeHost["prompts"] = []
  const aborts: string[] = []
  return {
    prompts,
    aborts,
    session: {
      async prompt(input) { prompts.push({ sessionID: input.path.id, body: input.body }); return {} },
      async promptAsync(input) { prompts.push({ sessionID: input.path.id, body: input.body }); return {} },
      async messages() { return { data: [] } },
      async abort(input) { aborts.push(input.path.id); return {} },
    },
  }
}
