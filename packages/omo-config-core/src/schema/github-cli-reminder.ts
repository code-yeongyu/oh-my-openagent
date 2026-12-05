import * as z from "zod"

/**
 * The reminder OmO Native appends when an agent runs the `gh` CLI: use the built-in `github` skill instead, and report
 * what the skill lacks to omo. `enabled` defaults to true; `false` turns the reminder off.
 */
export const OmoGithubCliReminderSettingsSchema = z
  .object({
    enabled: z.boolean().optional(),
  })
  .strict()

export type OmoGithubCliReminderSettings = z.infer<typeof OmoGithubCliReminderSettingsSchema>

export function isGithubCliReminderEnabled(config: {
  readonly github_cli_reminder?: OmoGithubCliReminderSettings | undefined
}): boolean {
  return config.github_cli_reminder?.enabled ?? true
}
