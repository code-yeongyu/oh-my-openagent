export function withPinnedColdStart<Env extends Readonly<Record<string, string | undefined>>>(
  env: Env,
  agentDir: string,
  platform?: NodeJS.Platform,
): Env & { readonly SENPI_RPC_HOST_COLD_START?: string }
