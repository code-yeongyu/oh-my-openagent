import type * as ZodNS from "zod"
import {
  GIT_ENV_PREFIX_VALIDATION_MESSAGE,
  assertValidGitEnvPrefix,
  isValidGitEnvPrefix,
} from "./git-env-prefix-validation"
import { createLazyZodSchema, loadZod } from "./lazy-zod"

export { GIT_ENV_PREFIX_VALIDATION_MESSAGE, isValidGitEnvPrefix }

export const GitEnvPrefixSchema: ZodNS.ZodDefault<ZodNS.ZodString> = createLazyZodSchema(() =>
  loadZod()
    .z.string()
    .refine(isValidGitEnvPrefix, { message: GIT_ENV_PREFIX_VALIDATION_MESSAGE })
    .default("GIT_MASTER=1"),
)
