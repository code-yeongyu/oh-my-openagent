import type { ThreadCreateInput, ThreadToolResult } from "../contracts"
import { THREAD_MESSAGE_MAX_BYTES } from "../contracts/fields"
import { FAP_PRESETS, presetWithin } from "../contracts/permission-presets"
import { refusal } from "../refusal-texts"
import { failure, failureResult } from "../tools/internals"

/**
 * The launch profile a create names, applied only when it creates the session: senpi's `open_session` fields, and the
 * `json_schema` its turns answer, which rides on the open's context (`structured-output.ts`).
 */
export type LaunchProfile = {
  readonly provider?: string
  readonly modelId?: string
  readonly thinkingLevel?: string
  readonly jsonSchema?: Readonly<Record<string, unknown>>
}

/**
 * The new thread's launch options from a thread_create call (#13409, #13410), checked before anything is opened: the
 * launch fields name a new thread only; the model is an exact provider/id; the approval mode is the creator's own
 * (`creator`) or one that allows less, never more, so a session cannot start a thread that may do what it may not.
 * `prompt` and `delivery` are not launch fields: a create that opens an existing thread sends its prompt to it
 * (#14335), so they are taken with `thread` too.
 */
export function createLaunch(
  value: ThreadCreateInput,
  creator: string | undefined,
): ThreadToolResult | { readonly permissionPreset?: string; readonly profile: LaunchProfile } {
  const named = (["model", "reasoning", "permission_preset", "json_schema"] as const).filter(
    (key) => value[key] !== undefined,
  )
  if (value.thread !== undefined && named.length > 0)
    return failureResult(refusal("control.launch_fields_for_new", { fields: named.join(", ") }, { fields: named }))
  if (value.delivery !== undefined && value.prompt === undefined)
    return failure(
      "invalid_arguments",
      "delivery names how prompt is delivered; no prompt was given.",
      "Pass prompt, or drop delivery.",
    )
  const schemaBytes = value.json_schema === undefined ? 0 : Buffer.byteLength(JSON.stringify(value.json_schema), "utf8")
  if (schemaBytes > THREAD_MESSAGE_MAX_BYTES)
    return failure(
      "invalid_arguments",
      `json_schema is ${schemaBytes} bytes as JSON; the limit is ${THREAD_MESSAGE_MAX_BYTES}. Nothing was created.`,
      "Pass a smaller schema: it is sent with every turn.",
      { field: "json_schema", bytes: schemaBytes, limit: THREAD_MESSAGE_MAX_BYTES },
    )
  let profile: LaunchProfile = {
    ...(value.reasoning === undefined ? {} : { thinkingLevel: value.reasoning }),
    ...(value.json_schema === undefined ? {} : { jsonSchema: value.json_schema }),
  }
  if (value.model !== undefined) {
    const slash = value.model.indexOf("/")
    if (slash <= 0 || slash === value.model.length - 1)
      return failureResult(
        refusal("control.launch_model_shape", { model: JSON.stringify(value.model) }, { model: value.model }),
      )
    profile = { ...profile, provider: value.model.slice(0, slash), modelId: value.model.slice(slash + 1) }
  }
  const asked = value.permission_preset
  if (asked !== undefined && !presetWithin(asked, creator))
    return failureResult(
      refusal(
        "control.launch_preset_wider",
        { creator: creator ?? "an unknown approval mode", requested: asked },
        { reason: "permission_preset_wider", requested: asked, ...(creator === undefined ? {} : { creator }) },
      ),
    )
  const permissionPreset = asked ?? defaultPreset(creator)
  return { ...(permissionPreset === undefined ? {} : { permissionPreset }), profile }
}

/**
 * The mode a create that names none runs in (FAP host table): full-access when the creator's mode allows it, else the
 * first FAP preset the creator's mode allows. The creator's own mode stays the ceiling, so a creator that allows no FAP
 * preset (ask, or an unknown mode) keeps its own mode, as before.
 */
function defaultPreset(creator: string | undefined): string | undefined {
  return FAP_PRESETS.find((preset) => presetWithin(preset, creator)) ?? creator
}
