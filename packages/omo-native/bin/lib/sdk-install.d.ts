export function sdkRoot(
  input?: unknown,
  ports?: {
    readonly packageDir: string
    readonly fs: { readonly readFile: (path: string) => Promise<string> }
  },
): Promise<
  | { readonly kind: "ok"; readonly value: { readonly path: string } }
  | {
      readonly kind: "error"
      readonly error: {
        readonly code: "not_implemented"
        readonly message: string
        readonly next_action: string
        readonly details: { readonly entry: string }
      }
    }
>

export function installCore(): {
  readonly sdkRoot: (input?: unknown) => ReturnType<typeof sdkRoot>
}
