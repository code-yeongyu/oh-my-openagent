/** What a log line says about a caught error. */
export const errorReason = (error: unknown): string => (error instanceof Error ? error.message : String(error))
