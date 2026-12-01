// The engine port of first-party design 4.6, as far as slice E1c has wired it: `models.list`, the engine's exported
// function (`@code-yeongyu/senpi/engine`), with the answer shape it gives. A test or a parity scenario passes a fake.

export type EngineListedModel = { readonly provider: string; readonly id: string; readonly name?: string }

export type EngineModelListing =
  | { readonly kind: "ok"; readonly value: { readonly models: readonly EngineListedModel[] } }
  | {
      readonly kind: "error"
      readonly error: {
        readonly code: string
        readonly message: string
        readonly details?: Readonly<Record<string, unknown>>
      }
    }

export type EnginePort = {
  readonly models: { readonly list: (input: { readonly available: true }) => Promise<EngineModelListing> }
}
