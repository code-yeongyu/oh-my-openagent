export function createBisect(options: {
  readonly repo: string
  readonly gh: (args: string[]) => string
  readonly git: (args: string[]) => string
  readonly now: number
}): string[]
