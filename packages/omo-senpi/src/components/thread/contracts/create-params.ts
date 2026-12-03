import { Type } from "typebox"

import { IdempotencyKey, THREAD_MESSAGE_MAX_BYTES, ThreadDeliveryMode, thinkingLevel } from "./fields"

export const ThreadCreateParams = Type.Object({
  resume: Type.Optional(
    Type.Literal(true, { description: "Resume an existing interrupted run. Never releases a person's Stop." }),
  ),
  all_scope: Type.Optional(
    Type.Boolean({
      description:
        "A resume resolves its target across workspaces. A new thread already finds an existing one in every workspace and on every device, so true changes nothing there and false is refused.",
    }),
  ),
  thread: Type.Optional(
    Type.String({
      minLength: 1,
      description:
        "Id or alias of an EXISTING thread to open, on whichever of the account's devices holds it; leave unset to create a new thread. Never combined with device.",
    }),
  ),
  device: Type.Optional(
    Type.String({
      minLength: 1,
      description:
        "Account device to create the new thread on (from thread_list with all_scope, which is tool.thread_list({ all_scope: true }) in an eval cell); leave unset to create it on this device. Only for a new thread.",
    }),
  ),
  alias: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 64,
      description:
        'Account-wide alias for the new thread, usable instead of its id in every thread tool; an alias another thread holds returns alias_taken naming the holder. With no signed-in account it becomes the thread\'s local name instead (unless name is set) and the result carries alias_scope "local".',
    }),
  ),
  name: Type.Optional(
    Type.String({
      description:
        "Display label for the new thread; an existing thread with the same normalized name returns name_conflict, and later renames change only the label while the thread value stays the address. Also accepted as title.",
    }),
  ),
  cwd: Type.Optional(
    Type.String({
      description:
        "Working directory the new thread runs in; leaving it unset keeps the thread inside the caller's workspace. A relative path resolves against the caller's folder on this device; on another device pass an absolute path of that device (thread_list with all_scope, which is tool.thread_list({ all_scope: true }) in an eval cell, shows its threads' folders). A folder that does not exist refuses the create with invalid_arguments.",
    }),
  ),
  worktree: Type.Optional(
    Type.Object(
      {
        branch: Type.Optional(
          Type.String({
            minLength: 1,
            maxLength: 200,
            description: "New branch the worktree checks out; must not exist yet. Default: omo/thread-<time>.",
          }),
        ),
        base: Type.Optional(
          Type.String({
            minLength: 1,
            maxLength: 200,
            description: "Commit, branch or tag the new branch starts at. Default: the repository's HEAD.",
          }),
        ),
      },
      {
        additionalProperties: false,
        description:
          "Create a new git worktree for the new thread and start the thread in it, on the device the thread is created on: from the repository at cwd (the caller's folder when cwd is unset; required with device), on a new branch, in OmO's worktrees folder on that device. The result's thread.worktree names its path, branch and base commit. A folder that is not a git repository, a branch that exists, a path that exists, no disk space or no permission each refuse the create with a typed code and details.reason; nothing is opened then. Only for a new thread.",
      },
    ),
  ),
  metadata: Type.Optional(
    Type.Unknown({
      description:
        "One JSON value stored with the new thread and shown by thread_read (tool.thread_read() in an eval cell); omo never reads it. At most 4096 bytes as JSON; a larger value is refused metadata_too_large and nothing is created. Only for a new thread.",
    }),
  ),
  fork_from: Type.Optional(
    Type.String({
      description:
        "Durable id of an existing thread to fork. The engine does not fork on open yet (#13031), so this is refused with unsupported (details.reason fork_unsupported) and nothing is created; create a thread and hand it the context with thread_send (tool.thread_send() in an eval cell) instead.",
    }),
  ),
  skills: Type.Optional(
    Type.Array(Type.String({ minLength: 1, maxLength: 64 }), {
      minItems: 1,
      maxItems: 16,
      description:
        "Names of installed skills the new thread follows from its first turn, as if each were loaded with /skill. A path or text that is not a skill name refuses the create. The new session applies each name its own skill registry holds and logs any it does not; the result's thread.requested_skills echoes the names passed.",
    }),
  ),
  model: Type.Optional(
    Type.String({
      minLength: 3,
      description:
        "Model the new thread runs on, as an exact provider/id of the device it is created on (listed by thread_set_model, which is tool.thread_set_model() in an eval cell); the session is created on it, and a model that device cannot run refuses the create with model_not_found and opens nothing. Default: that device's own default. Only for a new thread.",
    }),
  ),
  reasoning: Type.Optional(
    thinkingLevel(
      "Thinking level the new thread starts with. Default: that device's own default. Only for a new thread. Also accepted as thinking or thinking_level.",
    ),
  ),
  permission_preset: Type.Optional(
    // Spelled out, not mapped from PERMISSION_PRESETS: a mapped array loses the literal types, so the field's static
    // type read as never (#15765). ./param-types.pins.test.ts holds this union equal to PermissionPreset.
    Type.Union(
      [
        Type.Literal("full-access"),
        Type.Literal("workspace"),
        Type.Literal("accept-edits"),
        Type.Literal("auto"),
        Type.Literal("read-only"),
        Type.Literal("ask"),
      ],
      {
        description:
          "Approval mode the new thread runs in: this session's own mode or one that allows less (full-access > workspace > accept-edits > read-only > ask; auto sits between full-access and ask only). A wider mode refuses the create with scope_denied. Default: this session's own mode. Only for a new thread.",
      },
    ),
  ),
  json_schema: Type.Optional(
    Type.Record(Type.String(), Type.Unknown(), {
      description:
        "JSON Schema each turn's final answer must satisfy; tool.thread_read() shows turn.structured_output or turn.structured_error. New thread only, at most 32 KiB.",
    }),
  ),
  prompt: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: THREAD_MESSAGE_MAX_BYTES,
      description: `First message for the new thread, delivered as thread_send (tool.thread_send() in an eval cell) delivers it once the thread exists (delivery picks its mode); the result's prompt field names that delivery, or its failure while the thread stays created. Covered by the same idempotency_key as the create. Also sent when thread opens an existing thread: it goes to that thread (#14335). Longer than ${THREAD_MESSAGE_MAX_BYTES} UTF-8 bytes returns message_too_large. Also accepted as message.`,
    }),
  ),
  delivery: Type.Optional(ThreadDeliveryMode),
  idempotency_key: IdempotencyKey,
})
