import { z } from "zod"

export const NotificationConfigSchema = z.object({
  /** Force enable session-notification even if external notification plugins are detected (default: false) */
  force_enable: z.boolean().optional(),
  /** Maximum number of sessions to track before cleanup (default: 100) */
  max_tracked_sessions: z.number().int().min(1).optional(),
})

export type NotificationConfig = z.infer<typeof NotificationConfigSchema>
