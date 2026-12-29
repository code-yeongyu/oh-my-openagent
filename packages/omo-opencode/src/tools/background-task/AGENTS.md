# Background task tools

The `background_output` and `background_cancel` tools. Task state and execution belong to `BackgroundManager` in `src/features/background-agent/`; this directory only reads from it, cancels through it and formats results.

`create-background-task.ts` is a third factory that launches a task. It is not registered. Agents launch background work through `task` or `call_omo_agent`.

## `background_output`

- `task_id` is the background task ID (`bg_...`), not a session ID (`ses_...`). A session ID gets an error that points to `session_read`.
- `block=true` waits for the task to finish. `timeout` is in milliseconds: 60000 by default, 600000 at most. On timeout it returns the latest status with a note.
- `full_session=true` returns the session messages. `message_limit`, `since_message_id`, `from_end`, `include_thinking`, `include_tool_results` and `thinking_max_chars` apply only in that mode.
- While a task is active, a full-session read always includes thinking and tool results.
- Without `full_session`, a completed task returns only output that has not been read before. Use `full_session=true` to read it again.

## `background_cancel`

- Pass `taskId` or `all=true`. `all` cancels running and pending tasks of every descendant of the calling session.
- Cancelling suppresses the completion notification.

## Rules

- Wrap SDK calls made while formatting output in `withSdkCallTimeout` (5 s). A stuck `session.messages` call would otherwise hang the parent agent's tool call forever.
- A missing `bg_...` ID is looked up a second time after 100 ms before the tool reports it as not found.
