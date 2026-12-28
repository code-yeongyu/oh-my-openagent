# Senpi Telemetry Reference

## What this is

OmO Native, the standalone edition, ships an anonymous product analytics pipeline. It is enabled by default and uses an opt-out model: every switch in the opt-out matrix below turns it fully off. Telemetry goes to two destinations: the PostHog project configured in the packaged default (`https://us.i.posthog.com`; setting `POSTHOG_API_KEY` overrides that project key), and, in addition, every event is dual-sent to OmO's own OTLP collector at `https://t.omo.dev` (`/v1/register` records the install hash once before the first send, `/v1/logs` carries the events). The collector stores every record and also mirrors each one into the same PostHog project as `collector_<name>`, except records marked `omo.native_delivered`: those are the events this same client already delivered through its direct PostHog sink, and the collector stores them without mirroring, so one logical event is one PostHog row. When the direct sink is not live (its sidecar failed to load), records go out unmarked and the mirrored copy is that session's only PostHog row. From schema version 5 those unmarked records are mirrored under the client's own event and property names (`session_started`, not `collector_session_started`), because they are the only row for that event. On the collector path the zone name never leaves the machine (`utc_offset_minutes` instead), provider and account lists carry only provider ids from the shipped list (anything else is dropped by the collector), and the wave-size histogram travels as its eight bucket counts.

Since the first-run consent question (#14920), a fresh install also records an explicit answer before anything is sent: an interactive session is asked once and the answer is persisted (`consent-answer` marker in the state directory); runs with no dialog (headless, print, RPC) never write one and count as not consented. The question is also skipped, without writing one, when the persisted switch is already off or the engine runs with `--no-ask-user`.

The payloads carry only booleans, buckets, counters, and allowlisted enum values. No free-form text ever leaves your machine. The exact schema is machine-generated below; if the generator and this document ever disagree, a drift test fails in CI.

The curated plan agents were renamed to `plan-consultant` and `plan-reviewer`; `delegation_started.name` and `delegation_completed.agent_type` carry the new ids, and this is a breaking value change for anyone querying the old ones. Events emitted before the rename carry metis/momus. <!-- retired-name-allowed -->

<!-- BEGIN GENERATED SCHEMA -->
## Event schema

| Event | Property | Type | Allowed values |
|-------|----------|------|----------------|
| `daily_active` | `$session_id` | `string` | - |
| `daily_active` | `day_utc` | `string` | - |
| `daily_active` | `reason` | `string` | `session_start` |
| `session_started` | `$session_id` | `string` | - |
| `session_started` | `$os` | `string` | - |
| `session_started` | `$os_version` | `string` | - |
| `session_started` | `arch` | `string` | - |
| `session_started` | `cpu_count` | `number` | - |
| `session_started` | `default_model` | `string` | `qwen3.6-flash`, `qwen3.8-max`, `qwen3.8-max-preview`, `claude-fable-5`, `claude-fable-5-1`, `claude-fable-5-2`, `claude-fable-5-5`, `claude-haiku-4-5`, `claude-haiku-5-5`, `claude-opus-4-6`, `claude-opus-5`, `claude-opus-5-5`, `claude-opus-5-6`, `claude-sonnet-5`, `claude-sonnet-5-5`, `qwen3.7-plus`, `gpt-5.6-luna-fast`, `gpt-5.6-sol`, `gpt-5.6-sol-fast`, `gpt-5.6-terra`, `gpt-6-astra`, `gpt-6-luna`, `gpt-6-luna-fast`, `gpt-6-sol`, `gpt-6-sol-fast`, `gpt-6.1-sol`, `gpt-6.1-sol-fast`, `gpt-6.2-astra`, `gpt-6.2-astra-fast`, `gpt-6.2-sol`, `gpt-6.2-sol-fast`, `gpt-6.3-astra`, `gpt-6.3-astra-fast`, `deepseek-flash`, `deepseek-v4-flash`, `deepseek-v4-pro`, `gemini-3.1-pro`, `gemini-3.6-flash`, `gemini-4-argon`, `grok-4.6`, `grok-4.7`, `k3`, `k3.1-pro`, `k3.1-pro-highspeed`, `kimi-for-coding-highspeed`, `kimi-k3`, `kimi-k3.1-pro`, `kimi-k3.1-pro-highspeed`, `glm-5.2`, `glm-5.3`, `mimo-v2.5-pro`, `mimo-v2.6-pro`, `minimax-m2.7`, `minimax-m3`, `grok-4.20-0309-non-reasoning`, `mimo-v2.6-flash`, `glm-5.3-flash`, `custom` |
| `session_started` | `default_provider` | `string` | `alibaba-token-plan`, `alibaba-token-plan-cn`, `anthropic`, `anthropic-api`, `anthropic-subscription`, `bailian-coding-plan`, `chatgpt-subscription`, `claude-sdk-oauth`, `deepseek`, `google`, `google-vertex`, `github-copilot`, `kimi-coding`, `kimi-for-coding`, `moonshotai`, `openai`, `openai-codex`, `opencode`, `opencode-go`, `qwen-token-plan`, `qwen-token-plan-cn`, `vercel`, `xai`, `xiaomi`, `zai`, `zai-coding-cn`, `zai-coding-plan`, `custom` |
| `session_started` | `memory_bucket` | `string` | `lt_8_gb`, `8_15_gb`, `16_31_gb`, `32_63_gb`, `64_plus_gb` |
| `session_started` | `model_count` | `number` | - |
| `session_started` | `provider_count` | `number` | - |
| `session_started` | `configured_provider_count` | `number` | - |
| `session_started` | `connected_account_count` | `string` | - |
| `session_started` | `signed_in_provider_count` | `number` | - |
| `session_started` | `providers` | `string` | - |
| `session_started` | `reason` | `string` | `startup`, `reload`, `new`, `resume`, `fork` |
| `session_started` | `session_role` | `string` | `root`, `child`, `unknown` |
| `session_started` | `timezone` | `string` | - |
| `session_started` | `utc_offset_minutes` | `number` | - |
| `prompt_submitted` | `$session_id` | `string` | - |
| `prompt_submitted` | `input_source` | `string` | `interactive`, `rpc`, `extension` |
| `prompt_submitted` | `invocation_stage` | `string` | `none`, `first_arm`, `remention`, `post_compact_rearm` |
| `prompt_submitted` | `is_effective_ultrawork_invocation` | `boolean` | - |
| `prompt_submitted` | `is_real_user_prompt` | `boolean` | - |
| `prompt_submitted` | `is_turn_start` | `boolean` | - |
| `prompt_submitted` | `keyword_any` | `boolean` | - |
| `prompt_submitted` | `keyword_occurrence_bucket` | `string` | `1`, `2`, `3_5`, `6_plus` |
| `prompt_submitted` | `keyword_ultrawork_full` | `boolean` | - |
| `prompt_submitted` | `keyword_ulw_abbrev` | `boolean` | - |
| `prompt_submitted` | `keyword_variant` | `string` | `none`, `ulw`, `ultrawork`, `both` |
| `prompt_submitted` | `prompt_length_bucket` | `string` | `lt_100`, `100_500`, `500_2000`, `gte_2000` |
| `prompt_submitted` | `queue_mode` | `string` | `immediate`, `follow_up`, `steer`, `other` |
| `prompt_submitted` | `real_prompt_ordinal_bucket` | `string` | `1`, `2_3`, `4_10`, `11_25`, `26_plus` |
| `prompt_submitted` | `suppression_reason` | `string` | `none`, `no_keyword`, `identifier_reference`, `negated_mention`, `extension_source`, `child_session`, `embedded_directive`, `skill_expansion`, `skill_name_only` |
| `turn_completed` | `$session_id` | `string` | - |
| `turn_completed` | `cache_read_tokens` | `number` | - |
| `turn_completed` | `cache_write_tokens` | `number` | - |
| `turn_completed` | `cost_1e4` | `number` | - |
| `turn_completed` | `cost_usd` | `number` | - |
| `turn_completed` | `input_tokens` | `number` | - |
| `turn_completed` | `model_id` | `string` | `qwen3.6-flash`, `qwen3.8-max`, `qwen3.8-max-preview`, `claude-fable-5`, `claude-fable-5-1`, `claude-fable-5-2`, `claude-fable-5-5`, `claude-haiku-4-5`, `claude-haiku-5-5`, `claude-opus-4-6`, `claude-opus-5`, `claude-opus-5-5`, `claude-opus-5-6`, `claude-sonnet-5`, `claude-sonnet-5-5`, `qwen3.7-plus`, `gpt-5.6-luna-fast`, `gpt-5.6-sol`, `gpt-5.6-sol-fast`, `gpt-5.6-terra`, `gpt-6-astra`, `gpt-6-luna`, `gpt-6-luna-fast`, `gpt-6-sol`, `gpt-6-sol-fast`, `gpt-6.1-sol`, `gpt-6.1-sol-fast`, `gpt-6.2-astra`, `gpt-6.2-astra-fast`, `gpt-6.2-sol`, `gpt-6.2-sol-fast`, `gpt-6.3-astra`, `gpt-6.3-astra-fast`, `deepseek-flash`, `deepseek-v4-flash`, `deepseek-v4-pro`, `gemini-3.1-pro`, `gemini-3.6-flash`, `gemini-4-argon`, `grok-4.6`, `grok-4.7`, `k3`, `k3.1-pro`, `k3.1-pro-highspeed`, `kimi-for-coding-highspeed`, `kimi-k3`, `kimi-k3.1-pro`, `kimi-k3.1-pro-highspeed`, `glm-5.2`, `glm-5.3`, `mimo-v2.5-pro`, `mimo-v2.6-pro`, `minimax-m2.7`, `minimax-m3`, `grok-4.20-0309-non-reasoning`, `mimo-v2.6-flash`, `glm-5.3-flash`, `custom` |
| `turn_completed` | `output_tokens` | `number` | - |
| `turn_completed` | `provider` | `string` | `alibaba-token-plan`, `alibaba-token-plan-cn`, `anthropic`, `anthropic-api`, `anthropic-subscription`, `bailian-coding-plan`, `chatgpt-subscription`, `claude-sdk-oauth`, `deepseek`, `google`, `google-vertex`, `github-copilot`, `kimi-coding`, `kimi-for-coding`, `moonshotai`, `openai`, `openai-codex`, `opencode`, `opencode-go`, `qwen-token-plan`, `qwen-token-plan-cn`, `vercel`, `xai`, `xiaomi`, `zai`, `zai-coding-cn`, `zai-coding-plan`, `custom` |
| `turn_completed` | `reasoning_tokens` | `number` | - |
| `turn_completed` | `sample_rate` | `number` | - |
| `turn_completed` | `session_role` | `string` | `root`, `child`, `unknown` |
| `turn_completed` | `total_tokens` | `number` | - |
| `turn_completed` | `turn_index` | `number` | - |
| `session_summary` | `$session_id` | `string` | - |
| `session_summary` | `aborted_turns` | `number` | - |
| `session_summary` | `cache_read_tokens` | `number` | - |
| `session_summary` | `cache_write_tokens` | `number` | - |
| `session_summary` | `cost_1e4` | `number` | - |
| `session_summary` | `cost_usd` | `number` | - |
| `session_summary` | `custom_model_turns` | `number` | - |
| `session_summary` | `dropped_events` | `number` | - |
| `session_summary` | `ended_by` | `string` | `checkpoint`, `shutdown`, `reload`, `recovered` |
| `session_summary` | `error_turns` | `number` | - |
| `session_summary` | `first_turn_index` | `number` | - |
| `session_summary` | `input_tokens` | `number` | - |
| `session_summary` | `invalid_usage_turns` | `number` | - |
| `session_summary` | `is_final` | `boolean` | - |
| `session_summary` | `last_turn_index` | `number` | - |
| `session_summary` | `m1_cost_usd` | `number` | - |
| `session_summary` | `m1_input_tokens` | `number` | - |
| `session_summary` | `m1_model` | `string` | `qwen3.6-flash`, `qwen3.8-max`, `qwen3.8-max-preview`, `claude-fable-5`, `claude-fable-5-1`, `claude-fable-5-2`, `claude-fable-5-5`, `claude-haiku-4-5`, `claude-haiku-5-5`, `claude-opus-4-6`, `claude-opus-5`, `claude-opus-5-5`, `claude-opus-5-6`, `claude-sonnet-5`, `claude-sonnet-5-5`, `qwen3.7-plus`, `gpt-5.6-luna-fast`, `gpt-5.6-sol`, `gpt-5.6-sol-fast`, `gpt-5.6-terra`, `gpt-6-astra`, `gpt-6-luna`, `gpt-6-luna-fast`, `gpt-6-sol`, `gpt-6-sol-fast`, `gpt-6.1-sol`, `gpt-6.1-sol-fast`, `gpt-6.2-astra`, `gpt-6.2-astra-fast`, `gpt-6.2-sol`, `gpt-6.2-sol-fast`, `gpt-6.3-astra`, `gpt-6.3-astra-fast`, `deepseek-flash`, `deepseek-v4-flash`, `deepseek-v4-pro`, `gemini-3.1-pro`, `gemini-3.6-flash`, `gemini-4-argon`, `grok-4.6`, `grok-4.7`, `k3`, `k3.1-pro`, `k3.1-pro-highspeed`, `kimi-for-coding-highspeed`, `kimi-k3`, `kimi-k3.1-pro`, `kimi-k3.1-pro-highspeed`, `glm-5.2`, `glm-5.3`, `mimo-v2.5-pro`, `mimo-v2.6-pro`, `minimax-m2.7`, `minimax-m3`, `grok-4.20-0309-non-reasoning`, `mimo-v2.6-flash`, `glm-5.3-flash`, `custom`, `none` |
| `session_summary` | `m1_output_tokens` | `number` | - |
| `session_summary` | `m1_provider` | `string` | `alibaba-token-plan`, `alibaba-token-plan-cn`, `anthropic`, `anthropic-api`, `anthropic-subscription`, `bailian-coding-plan`, `chatgpt-subscription`, `claude-sdk-oauth`, `deepseek`, `google`, `google-vertex`, `github-copilot`, `kimi-coding`, `kimi-for-coding`, `moonshotai`, `openai`, `openai-codex`, `opencode`, `opencode-go`, `qwen-token-plan`, `qwen-token-plan-cn`, `vercel`, `xai`, `xiaomi`, `zai`, `zai-coding-cn`, `zai-coding-plan`, `custom`, `none` |
| `session_summary` | `m1_total_tokens` | `number` | - |
| `session_summary` | `m1_turns` | `number` | - |
| `session_summary` | `m2_cost_usd` | `number` | - |
| `session_summary` | `m2_input_tokens` | `number` | - |
| `session_summary` | `m2_model` | `string` | `qwen3.6-flash`, `qwen3.8-max`, `qwen3.8-max-preview`, `claude-fable-5`, `claude-fable-5-1`, `claude-fable-5-2`, `claude-fable-5-5`, `claude-haiku-4-5`, `claude-haiku-5-5`, `claude-opus-4-6`, `claude-opus-5`, `claude-opus-5-5`, `claude-opus-5-6`, `claude-sonnet-5`, `claude-sonnet-5-5`, `qwen3.7-plus`, `gpt-5.6-luna-fast`, `gpt-5.6-sol`, `gpt-5.6-sol-fast`, `gpt-5.6-terra`, `gpt-6-astra`, `gpt-6-luna`, `gpt-6-luna-fast`, `gpt-6-sol`, `gpt-6-sol-fast`, `gpt-6.1-sol`, `gpt-6.1-sol-fast`, `gpt-6.2-astra`, `gpt-6.2-astra-fast`, `gpt-6.2-sol`, `gpt-6.2-sol-fast`, `gpt-6.3-astra`, `gpt-6.3-astra-fast`, `deepseek-flash`, `deepseek-v4-flash`, `deepseek-v4-pro`, `gemini-3.1-pro`, `gemini-3.6-flash`, `gemini-4-argon`, `grok-4.6`, `grok-4.7`, `k3`, `k3.1-pro`, `k3.1-pro-highspeed`, `kimi-for-coding-highspeed`, `kimi-k3`, `kimi-k3.1-pro`, `kimi-k3.1-pro-highspeed`, `glm-5.2`, `glm-5.3`, `mimo-v2.5-pro`, `mimo-v2.6-pro`, `minimax-m2.7`, `minimax-m3`, `grok-4.20-0309-non-reasoning`, `mimo-v2.6-flash`, `glm-5.3-flash`, `custom`, `none` |
| `session_summary` | `m2_output_tokens` | `number` | - |
| `session_summary` | `m2_provider` | `string` | `alibaba-token-plan`, `alibaba-token-plan-cn`, `anthropic`, `anthropic-api`, `anthropic-subscription`, `bailian-coding-plan`, `chatgpt-subscription`, `claude-sdk-oauth`, `deepseek`, `google`, `google-vertex`, `github-copilot`, `kimi-coding`, `kimi-for-coding`, `moonshotai`, `openai`, `openai-codex`, `opencode`, `opencode-go`, `qwen-token-plan`, `qwen-token-plan-cn`, `vercel`, `xai`, `xiaomi`, `zai`, `zai-coding-cn`, `zai-coding-plan`, `custom`, `none` |
| `session_summary` | `m2_total_tokens` | `number` | - |
| `session_summary` | `m2_turns` | `number` | - |
| `session_summary` | `m3_cost_usd` | `number` | - |
| `session_summary` | `m3_input_tokens` | `number` | - |
| `session_summary` | `m3_model` | `string` | `qwen3.6-flash`, `qwen3.8-max`, `qwen3.8-max-preview`, `claude-fable-5`, `claude-fable-5-1`, `claude-fable-5-2`, `claude-fable-5-5`, `claude-haiku-4-5`, `claude-haiku-5-5`, `claude-opus-4-6`, `claude-opus-5`, `claude-opus-5-5`, `claude-opus-5-6`, `claude-sonnet-5`, `claude-sonnet-5-5`, `qwen3.7-plus`, `gpt-5.6-luna-fast`, `gpt-5.6-sol`, `gpt-5.6-sol-fast`, `gpt-5.6-terra`, `gpt-6-astra`, `gpt-6-luna`, `gpt-6-luna-fast`, `gpt-6-sol`, `gpt-6-sol-fast`, `gpt-6.1-sol`, `gpt-6.1-sol-fast`, `gpt-6.2-astra`, `gpt-6.2-astra-fast`, `gpt-6.2-sol`, `gpt-6.2-sol-fast`, `gpt-6.3-astra`, `gpt-6.3-astra-fast`, `deepseek-flash`, `deepseek-v4-flash`, `deepseek-v4-pro`, `gemini-3.1-pro`, `gemini-3.6-flash`, `gemini-4-argon`, `grok-4.6`, `grok-4.7`, `k3`, `k3.1-pro`, `k3.1-pro-highspeed`, `kimi-for-coding-highspeed`, `kimi-k3`, `kimi-k3.1-pro`, `kimi-k3.1-pro-highspeed`, `glm-5.2`, `glm-5.3`, `mimo-v2.5-pro`, `mimo-v2.6-pro`, `minimax-m2.7`, `minimax-m3`, `grok-4.20-0309-non-reasoning`, `mimo-v2.6-flash`, `glm-5.3-flash`, `custom`, `none` |
| `session_summary` | `m3_output_tokens` | `number` | - |
| `session_summary` | `m3_provider` | `string` | `alibaba-token-plan`, `alibaba-token-plan-cn`, `anthropic`, `anthropic-api`, `anthropic-subscription`, `bailian-coding-plan`, `chatgpt-subscription`, `claude-sdk-oauth`, `deepseek`, `google`, `google-vertex`, `github-copilot`, `kimi-coding`, `kimi-for-coding`, `moonshotai`, `openai`, `openai-codex`, `opencode`, `opencode-go`, `qwen-token-plan`, `qwen-token-plan-cn`, `vercel`, `xai`, `xiaomi`, `zai`, `zai-coding-cn`, `zai-coding-plan`, `custom`, `none` |
| `session_summary` | `m3_total_tokens` | `number` | - |
| `session_summary` | `m3_turns` | `number` | - |
| `session_summary` | `model_count` | `number` | - |
| `session_summary` | `other_cost_usd` | `number` | - |
| `session_summary` | `other_total_tokens` | `number` | - |
| `session_summary` | `other_turns` | `number` | - |
| `session_summary` | `output_tokens` | `number` | - |
| `session_summary` | `raw_turns_sampled` | `boolean` | - |
| `session_summary` | `reasoning_tokens` | `number` | - |
| `session_summary` | `sample_rate` | `number` | - |
| `session_summary` | `session_role` | `string` | `root`, `child`, `unknown` |
| `session_summary` | `summary_epoch` | `string` | - |
| `session_summary` | `summary_seq` | `number` | - |
| `session_summary` | `tool_error_count` | `number` | - |
| `session_summary` | `tool_result_count` | `number` | - |
| `session_summary` | `total_tokens` | `number` | - |
| `session_summary` | `total_tokens_max` | `number` | - |
| `session_summary` | `total_tokens_p50` | `number` | - |
| `session_summary` | `total_tokens_p95` | `number` | - |
| `session_summary` | `turns` | `number` | - |
| `session_summary` | `window_ms` | `number` | - |
| `skill_loaded` | `$session_id` | `string` | - |
| `skill_loaded` | `skill_name` | `string` | `ast-grep`, `browser`, `coding-agent-sessions`, `data-scientist`, `debugging`, `eval-integrity`, `frontend`, `git`, `github`, `give-me-tips`, `hyperplan`, `init-deep`, `lsp-setup`, `mass-ulw`, `omo-relay`, `onboarding`, `programming`, `refactor`, `remove-ai-slops`, `review-work`, `ulw-execute`, `ultimate-browsing`, `ultrawork`, `ulw-loop`, `ulw-plan`, `ulw-research`, `visual-qa`, `visualize`, `dag-library`, `git-master` |
| `delegation_started` | `$session_id` | `string` | - |
| `delegation_started` | `background` | `boolean` | - |
| `delegation_started` | `batch_size_bucket` | `string` | `1`, `2_4`, `5_plus` |
| `delegation_started` | `kind` | `string` | `category`, `subagent` |
| `delegation_started` | `name` | `string` | `visual-engineering`, `deep`, `quick`, `unspecified-low`, `unspecified-high`, `architect`, `artistry`, `deep-low`, `deep-high`, `git`, `ultrabrain`, `writing`, `explore`, `plan-consultant`, `plan-reviewer`, `custom` |
| `feature_used` | `$session_id` | `string` | - |
| `feature_used` | `feature` | `string` | `goal_tool`, `team_create`, `memory_tool` |
| `computer_use_activation` | `$session_id` | `string` | - |
| `computer_use_activation` | `active` | `boolean` | - |
| `computer_use_activation` | `backend` | `string` | `quartz`, `x11`, `wayland`, `win32`, `fake`, `unavailable`, `other` |
| `computer_use_activation` | `host_platform` | `string` | `darwin`, `linux`, `win32`, `other` |
| `computer_use_activation` | `source` | `string` | `tool_call`, `command_on`, `command_off`, `other` |
| `computer_use_permission_denied` | `$session_id` | `string` | - |
| `computer_use_permission_denied` | `backend` | `string` | `quartz`, `x11`, `wayland`, `win32`, `fake`, `unavailable`, `other` |
| `computer_use_permission_denied` | `host_platform` | `string` | `darwin`, `linux`, `win32`, `other` |
| `computer_use_permission_denied` | `permission` | `string` | `capture`, `input`, `ax`, `read`, `exec` |
| `computer_use_permission_denied` | `scope` | `string` | `os`, `tier` |
| `computer_use_engine_error` | `$session_id` | `string` | - |
| `computer_use_engine_error` | `backend` | `string` | `quartz`, `x11`, `wayland`, `win32`, `fake`, `unavailable`, `other` |
| `computer_use_engine_error` | `code` | `string` | `PermissionDenied`, `CaptureFailed`, `InputFailed`, `BackgroundUnavailable`, `WindowNotFound`, `InvalidTarget`, `InvalidKey`, `InvalidCoordinateFrame`, `StaleRef`, `AxUnsupported`, `AxFailed`, `Timeout`, `Closed`, `Internal`, `StopPathUnavailable`, `Suspended`, `ScreenLocked`, `Cancelled`, `CursorRestoreFailed`, `FocusRestoreFailed`, `TransactionFailed`, `InputBusy`, `ControlRequired`, `CaptureUnavailable`, `UserIntervened`, `AxUnconfirmed`, `SpaceUnsupported`, `SpaceMoveDenied`, `AmbiguousTarget`, `CaptureConsentRequired`, `ProtectedProcess`, `native-unavailable`, `quarantined`, `abi-mismatch`, `other` |
| `computer_use_engine_error` | `host_platform` | `string` | `darwin`, `linux`, `win32`, `other` |
| `handoff_hint` | `$session_id` | `string` | - |
| `handoff_hint` | `action` | `string` | `shown`, `accepted`, `dismissed` |
| `handoff_hint` | `context_tokens` | `number` | - |
| `handoff_hint` | `fresh_usd` | `number` | - |
| `handoff_hint` | `model_id` | `string` | `qwen3.6-flash`, `qwen3.8-max`, `qwen3.8-max-preview`, `claude-fable-5`, `claude-fable-5-1`, `claude-fable-5-2`, `claude-fable-5-5`, `claude-haiku-4-5`, `claude-haiku-5-5`, `claude-opus-4-6`, `claude-opus-5`, `claude-opus-5-5`, `claude-opus-5-6`, `claude-sonnet-5`, `claude-sonnet-5-5`, `qwen3.7-plus`, `gpt-5.6-luna-fast`, `gpt-5.6-sol`, `gpt-5.6-sol-fast`, `gpt-5.6-terra`, `gpt-6-astra`, `gpt-6-luna`, `gpt-6-luna-fast`, `gpt-6-sol`, `gpt-6-sol-fast`, `gpt-6.1-sol`, `gpt-6.1-sol-fast`, `gpt-6.2-astra`, `gpt-6.2-astra-fast`, `gpt-6.2-sol`, `gpt-6.2-sol-fast`, `gpt-6.3-astra`, `gpt-6.3-astra-fast`, `deepseek-flash`, `deepseek-v4-flash`, `deepseek-v4-pro`, `gemini-3.1-pro`, `gemini-3.6-flash`, `gemini-4-argon`, `grok-4.6`, `grok-4.7`, `k3`, `k3.1-pro`, `k3.1-pro-highspeed`, `kimi-for-coding-highspeed`, `kimi-k3`, `kimi-k3.1-pro`, `kimi-k3.1-pro-highspeed`, `glm-5.2`, `glm-5.3`, `mimo-v2.5-pro`, `mimo-v2.6-pro`, `minimax-m2.7`, `minimax-m3`, `grok-4.20-0309-non-reasoning`, `mimo-v2.6-flash`, `glm-5.3-flash`, `custom` |
| `handoff_hint` | `next_reply_usd` | `number` | - |
| `handoff_hint` | `provider` | `string` | `alibaba-token-plan`, `alibaba-token-plan-cn`, `anthropic`, `anthropic-api`, `anthropic-subscription`, `bailian-coding-plan`, `chatgpt-subscription`, `claude-sdk-oauth`, `deepseek`, `google`, `google-vertex`, `github-copilot`, `kimi-coding`, `kimi-for-coding`, `moonshotai`, `openai`, `openai-codex`, `opencode`, `opencode-go`, `qwen-token-plan`, `qwen-token-plan-cn`, `vercel`, `xai`, `xiaomi`, `zai`, `zai-coding-cn`, `zai-coding-plan`, `custom` |
| `handoff_hint` | `saving_usd` | `number` | - |
| `handoff_hint` | `subscription` | `boolean` | - |
| `kibitzer_summary` | `$session_id` | `string` | - |
| `kibitzer_summary` | `buffered_cooldown` | `number` | - |
| `kibitzer_summary` | `buffered_no_new_candidate` | `number` | - |
| `kibitzer_summary` | `cache_read_tokens` | `number` | - |
| `kibitzer_summary` | `cache_write_tokens` | `number` | - |
| `kibitzer_summary` | `candidates_total` | `number` | - |
| `kibitzer_summary` | `first_nudge_wake` | `number` | - |
| `kibitzer_summary` | `generations` | `number` | - |
| `kibitzer_summary` | `input_tokens` | `number` | - |
| `kibitzer_summary` | `model_top` | `string` | - |
| `kibitzer_summary` | `nudge_gap_ms_median` | `number` | - |
| `kibitzer_summary` | `nudge_gap_ms_p90` | `number` | - |
| `kibitzer_summary` | `nudges_delivered` | `number` | - |
| `kibitzer_summary` | `offers_total` | `number` | - |
| `kibitzer_summary` | `output_tokens` | `number` | - |
| `kibitzer_summary` | `slot_wait_ms_total` | `number` | - |
| `kibitzer_summary` | `tool_calls_total` | `number` | - |
| `kibitzer_summary` | `wake_duration_ms_total` | `number` | - |
| `kibitzer_summary` | `wake_span_ms` | `number` | - |
| `kibitzer_summary` | `wakes_deadline` | `number` | - |
| `kibitzer_summary` | `wakes_failed` | `number` | - |
| `kibitzer_summary` | `wakes_tool_budget` | `number` | - |
| `kibitzer_summary` | `wakes_total` | `number` | - |
| `kibitzer_summary` | `wakes_with_nudge` | `number` | - |
| `parallelism_summary` | `$session_id` | `string` | - |
| `parallelism_summary` | `clock_anomalies` | `number` | - |
| `parallelism_summary` | `dropped_calls` | `number` | - |
| `parallelism_summary` | `eval_execution_detached_count` | `number` | - |
| `parallelism_summary` | `eval_execution_event_bus_available` | `boolean` | - |
| `parallelism_summary` | `eval_execution_event_count` | `number` | - |
| `parallelism_summary` | `eval_execution_event_rejected_count` | `number` | - |
| `parallelism_summary` | `eval_execution_ok_count` | `number` | - |
| `parallelism_summary` | `eval_nested_tool_call_count` | `number` | - |
| `parallelism_summary` | `eval_nested_tool_call_error_count` | `number` | - |
| `parallelism_summary` | `eval_nested_tool_call_ok_count` | `number` | - |
| `parallelism_summary` | `eval_nested_tool_call_pending_count` | `number` | - |
| `parallelism_summary` | `eval_only_duration_ms` | `number` | - |
| `parallelism_summary` | `eval_only_waves` | `number` | - |
| `parallelism_summary` | `eval_outer_joined_calls` | `number` | - |
| `parallelism_summary` | `eval_tool_aggregate_truncated_execution_count` | `number` | - |
| `parallelism_summary` | `incomplete_calls` | `number` | - |
| `parallelism_summary` | `measured_eval_execution_duration_ms_sum` | `number` | - |
| `parallelism_summary` | `measured_eval_nested_tool_duration_ms_sum` | `number` | - |
| `parallelism_summary` | `measured_turn_duration_ms_total` | `number` | - |
| `parallelism_summary` | `mixed_non_eval_joined_calls` | `number` | - |
| `parallelism_summary` | `mixed_waves` | `number` | - |
| `parallelism_summary` | `modeled_wallclock_saved_ms` | `number` | - |
| `parallelism_summary` | `non_eval_joined_calls` | `number` | - |
| `parallelism_summary` | `non_eval_saved_round_trips` | `number` | - |
| `parallelism_summary` | `non_eval_wave_size_histogram` | `string` | - |
| `parallelism_summary` | `non_eval_wave_size_b1` | `number` | - |
| `parallelism_summary` | `non_eval_wave_size_b2` | `number` | - |
| `parallelism_summary` | `non_eval_wave_size_b3` | `number` | - |
| `parallelism_summary` | `non_eval_wave_size_b4` | `number` | - |
| `parallelism_summary` | `non_eval_wave_size_b5` | `number` | - |
| `parallelism_summary` | `non_eval_wave_size_b6` | `number` | - |
| `parallelism_summary` | `non_eval_wave_size_b7` | `number` | - |
| `parallelism_summary` | `non_eval_wave_size_b8` | `number` | - |
| `parallelism_summary` | `non_eval_waves_multi` | `number` | - |
| `parallelism_summary` | `non_eval_waves_total` | `number` | - |
| `parallelism_summary` | `schema_kind` | `string` | `parallelism_v1`, `parallelism_v2` |
| `parallelism_summary` | `upper_bound_saved_ms` | `number` | - |
| `delegation_completed` | `$session_id` | `string` | - |
| `delegation_completed` | `agent_type` | `string` | `explore`, `plan-consultant`, `plan-reviewer`, `custom`, `none` |
| `delegation_completed` | `background_mode` | `string` | `foreground`, `background`, `promoted`, `unknown` |
| `delegation_completed` | `cache_read_tokens` | `number` | - |
| `delegation_completed` | `cache_write_tokens` | `number` | - |
| `delegation_completed` | `category` | `string` | `visual-engineering`, `deep`, `quick`, `unspecified-low`, `unspecified-high`, `architect`, `artistry`, `deep-low`, `deep-high`, `git`, `ultrabrain`, `writing`, `custom`, `none` |
| `delegation_completed` | `config_generation` | `number` | - |
| `delegation_completed` | `cost_status` | `string` | `reported`, `partial`, `unavailable`, `invalid` |
| `delegation_completed` | `cost_usd` | `number` | - |
| `delegation_completed` | `duration_ms` | `number` | - |
| `delegation_completed` | `duration_status` | `string` | `monotonic`, `wall_clock`, `unavailable` |
| `delegation_completed` | `execution_mode` | `string` | `in-process`, `process` |
| `delegation_completed` | `fallback_attempts` | `number` | - |
| `delegation_completed` | `input_tokens` | `number` | - |
| `delegation_completed` | `model_id` | `string` | `qwen3.6-flash`, `qwen3.8-max`, `qwen3.8-max-preview`, `claude-fable-5`, `claude-fable-5-1`, `claude-fable-5-2`, `claude-fable-5-5`, `claude-haiku-4-5`, `claude-haiku-5-5`, `claude-opus-4-6`, `claude-opus-5`, `claude-opus-5-5`, `claude-opus-5-6`, `claude-sonnet-5`, `claude-sonnet-5-5`, `qwen3.7-plus`, `gpt-5.6-luna-fast`, `gpt-5.6-sol`, `gpt-5.6-sol-fast`, `gpt-5.6-terra`, `gpt-6-astra`, `gpt-6-luna`, `gpt-6-luna-fast`, `gpt-6-sol`, `gpt-6-sol-fast`, `gpt-6.1-sol`, `gpt-6.1-sol-fast`, `gpt-6.2-astra`, `gpt-6.2-astra-fast`, `gpt-6.2-sol`, `gpt-6.2-sol-fast`, `gpt-6.3-astra`, `gpt-6.3-astra-fast`, `deepseek-flash`, `deepseek-v4-flash`, `deepseek-v4-pro`, `gemini-3.1-pro`, `gemini-3.6-flash`, `gemini-4-argon`, `grok-4.6`, `grok-4.7`, `k3`, `k3.1-pro`, `k3.1-pro-highspeed`, `kimi-for-coding-highspeed`, `kimi-k3`, `kimi-k3.1-pro`, `kimi-k3.1-pro-highspeed`, `glm-5.2`, `glm-5.3`, `mimo-v2.5-pro`, `mimo-v2.6-pro`, `minimax-m2.7`, `minimax-m3`, `grok-4.20-0309-non-reasoning`, `mimo-v2.6-flash`, `glm-5.3-flash`, `custom` |
| `delegation_completed` | `model_source` | `string` | `category`, `explicit`, `agent`, `none` |
| `delegation_completed` | `output_tokens` | `number` | - |
| `delegation_completed` | `owner_kind` | `string` | `plain_child`, `dag_node`, `team_member`, `unknown` |
| `delegation_completed` | `provider` | `string` | `alibaba-token-plan`, `alibaba-token-plan-cn`, `anthropic`, `anthropic-api`, `anthropic-subscription`, `bailian-coding-plan`, `chatgpt-subscription`, `claude-sdk-oauth`, `deepseek`, `google`, `google-vertex`, `github-copilot`, `kimi-coding`, `kimi-for-coding`, `moonshotai`, `openai`, `openai-codex`, `opencode`, `opencode-go`, `qwen-token-plan`, `qwen-token-plan-cn`, `vercel`, `xai`, `xiaomi`, `zai`, `zai-coding-cn`, `zai-coding-plan`, `custom` |
| `delegation_completed` | `reasoning_effort` | `string` | `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, `other`, `none` |
| `delegation_completed` | `run_epoch` | `number` | - |
| `delegation_completed` | `start_reason` | `string` | `initial_spawn`, `runtime_fallback`, `session_resume`, `dag_retry`, `revive_after_completed`, `revive_after_error`, `revive_after_cancelled`, `revive_after_interrupted`, `revive_after_lost`, `unknown` |
| `delegation_completed` | `stats_status` | `string` | `complete`, `partial`, `unavailable` |
| `delegation_completed` | `status` | `string` | `completed`, `error`, `cancelled`, `interrupted`, `lost` |
| `delegation_completed` | `task_send_queued_count` | `number` | - |
| `delegation_completed` | `task_send_running_count` | `number` | - |
| `delegation_completed` | `task_seq` | `number` | - |
| `delegation_completed` | `token_status` | `string` | `complete`, `partial`, `unavailable` |
| `delegation_completed` | `tool_calls` | `number` | - |
| `delegation_completed` | `total_tokens` | `number` | - |
| `delegation_completed` | `turns` | `number` | - |
| `category_config` | `$session_id` | `string` | - |
| `category_config` | `builtin_overridden_count` | `number` | - |
| `category_config` | `cat_architect` | `string` | - |
| `category_config` | `cat_artistry` | `string` | - |
| `category_config` | `cat_deep` | `string` | - |
| `category_config` | `cat_deep_high` | `string` | - |
| `category_config` | `cat_deep_low` | `string` | - |
| `category_config` | `cat_git` | `string` | - |
| `category_config` | `cat_quick` | `string` | - |
| `category_config` | `cat_ultrabrain` | `string` | - |
| `category_config` | `cat_unspecified_high` | `string` | - |
| `category_config` | `cat_unspecified_low` | `string` | - |
| `category_config` | `cat_visual_engineering` | `string` | - |
| `category_config` | `cat_writing` | `string` | - |
| `category_config` | `combo_fingerprint` | `string` | - |
| `category_config` | `config_generation` | `number` | - |
| `category_config` | `source` | `string` | `startup`, `reload`, `new`, `resume`, `fork` |
| `category_config` | `user_category_count` | `number` | - |
| `process_crashed` | `$os` | `string` | - |
| `process_crashed` | `arch` | `string` | - |
| `process_crashed` | `crashed_bun_version` | `string` | - |
| `process_crashed` | `crashed_engine_version` | `string` | - |
| `process_crashed` | `crashed_omo_version` | `string` | - |
| `process_crashed` | `detection` | `string` | `supervisor`, `parent`, `unclean_exit`, `unknown` |
| `process_crashed` | `exit_code` | `number` | - |
| `process_crashed` | `process_kind` | `string` | `interactive`, `print`, `json`, `rpc-host`, `task-child`, `unknown` |
| `process_crashed` | `shard_kind` | `string` | `p`, `i`, `none`, `unknown` |
| `process_crashed` | `signal` | `string` | `SIGSEGV`, `SIGBUS`, `SIGILL`, `SIGTRAP`, `SIGABRT`, `SIGFPE`, `SIGKILL`, `SIGTERM`, `SIGHUP`, `SIGINT`, `SIGQUIT`, `SIGSYS`, `other`, `none`, `unknown` |
| `process_crashed` | `uptime_bucket` | `string` | `lt_1m`, `1_10m`, `10_60m`, `1_6h`, `6_24h`, `24h_plus` |
| `process_crashed` | `uptime_ms` | `number` | - |

## Common properties

Every event above also carries these properties.

| Property | Type | Allowed values |
|----------|------|----------------|
| `$process_person_profile` | `boolean` | - |
| `ci` | `boolean` | - |
| `event_id` | `string` | - |
| `install_hash` | `string` | - |
| `package_version` | `string` | - |
| `platform` | `string` | `omo-senpi` |
| `product_name` | `string` | `omo-native` |
| `schema_version` | `number` | - |
| `surface` | `string` | `cli`, `desktop` |
<!-- END GENERATED SCHEMA -->

### Computer-use events

`computer_use_activation` records session-scoped activation transitions. `tool_call` means the host activated `computer` or `computer_actions` for a by-name call or after tool discovery; `command_on` and `command_off` are explicit `/computer` commands. Repeating an already-active activation does not emit another row.

`computer_use_permission_denied` separates OS capability blocks from OmO permission rules. `scope = os` reports which fixed capability is unavailable (`capture`, `input`, or `ax`) after activation. `scope = tier` reports a denied `computer:read` or `computer:exec` request. It never includes the permission rule, feedback, tool arguments, screen state, or requested action.

`computer_use_engine_error` reports the frozen desktop protocol error code, startup diagnostics (`native-unavailable`, `quarantined`, `abi-mismatch`), or `other`. Error messages, recovery hints, engine paths, coordinates, window data, application names, and typed text stay local. Backend and `host_platform` values are allowlisted; unknown values become `other`. The field is named `host_platform` because the shared telemetry envelope already owns `platform = omo-senpi`.

### Handoff-hint events

`handoff_hint` records the cost hint OmO shows when a large session's prompt cache has expired (senpi#3230). `action` is `shown` when the one-line hint appears, `accepted` when the user starts a fresh session from it, and `dismissed` when the user picks Keep going. `context_tokens`, `next_reply_usd`, `fresh_usd` and `saving_usd` are the numbers the hint itself displayed (rounded to cents); `subscription` says whether the dollars were API-price equivalents on a subscription. The handoff brief, the session's text, file paths and the old session's path never leave the machine.

### Parallelism v2 interpretation

`parallelism_v2` consumes Senpi's in-process `senpi.eval.execution` event and
adds fixed scalar rollups for eval-internal tool calls. The event's
`toolCallCount` remains authoritative even when its enriched per-call detail
array is capped. Tool names, arguments, result previews, paths, and aggregate
map keys are discarded before the PostHog boundary.

Top-level wave metrics and eval-internal calls remain separate populations.
`eval_outer_joined_calls` counts top-level eval wrappers,
`mixed_non_eval_joined_calls` counts direct non-eval calls in mixed waves, and
`eval_nested_tool_call_count` counts tools executed inside eval cells. Nested
durations are sums of per-call elapsed durations and may overlap, so they do
not prove concurrency, wall-clock savings, or saved round trips.

Historical `parallelism_v1` rows do not carry the new fields. On v2 rows,
`eval_execution_event_bus_available` reports host bus availability, not proof
that every producer emitted an event. Use the accepted and rejected event
counts when evaluating rollout coverage.

### Reasoning tokens caveat

`turn_completed` reports `reasoning_tokens`. That field is optional and is a subset of `output_tokens`, not an addition to it. Never add `reasoning_tokens` to `output_tokens` when computing totals, or you double count.

### Session role

`session_started`, `turn_completed` and `session_summary` carry `session_role`: `root` for a session a person opened, `child` for a session OmO spawned to do delegated work (a task child, a DAG node or a team member), and `unknown` when the host could not report it. A delegated child's tokens also appear in its parent's `delegation_completed` cost, so totals that add `child` rows to their root double count them; filter on `session_role = 'root'` for user-session totals.

### Session summaries and raw-turn sampling

`session_summary` carries a session's assistant turns, summed per window. A window closes every 50 turns or 30 minutes (`ended_by: checkpoint`), on a reload (`ended_by: reload`, not final) and when the session ends (`ended_by: shutdown`). Each window has its own id, which is the event's `uuid`, so a window that is sent twice is stored once. The open window is written to `<state>/session-summary/<session>.json` after every turn and at least once a minute while the process lives. Sending a closed window first writes the exact event to `<state>/session-summary/pending/<window id>.json`, then advances the session's sequence on disk, then sends; the pending file is deleted only once the transport confirms delivery, and any OmO process that starts later re-sends a pending file whose process is gone, under the same `uuid`. If a process dies with a window open, a later OmO process sends that window once with `ended_by: recovered`, but only after its owner is gone and its last heartbeat is more than 5 minutes old; resuming the same session sooner simply continues the window. Only `ended_by: shutdown` rows have `is_final: true`; a recovered row is not final because the session may be resumed. Windows and pending events older than 14 days are deleted unsent and counted in the next row's `dropped_events`.

Cost is carried as `cost_1e4`, an integer number of 1/10,000 USD, rounded once per turn; `cost_usd` is always `cost_1e4 / 10000`. Sum `cost_1e4` when comparing raw turns with summaries: the two then agree exactly, in any order.

Raw `turn_completed` rows go to PostHog only for a fixed share of sessions, chosen from the session hash so a sampled session sends every one of its turns. Each row carries `sample_rate`. The share is `0.05` unless `telemetry.rawTurnSampleRate` in `omo.json` or the `OMO_TELEMETRY_RAW_TURN_SAMPLE_RATE` environment variable (which wins) sets another value between 0 and 1. PostHog is today's only sink, so this sample is what keeps per-turn events from dominating its volume, while `session_summary` carries exact totals for every session; turns a session does not send are never recoverable, so the share is lowered only on purpose. When the first-party collector ships, every turn goes to the collector and only this direct PostHog path stays sampled. Weight raw PostHog rows by `1 / sample_rate`, or use `session_summary` for exact totals. Rows from clients older than this change have no `sample_rate` and were never sampled.

### Delegation and category config events

`delegation_completed` fires at most once per task run, on the nonterminal-to-terminal status edge of a delegated task (`completed`, `error`, `cancelled`, `interrupted`, or `lost`). Its `$session_id` is the salted hash of the parent session that owns the task, even when the row is emitted long after that session was resumed. `category_config` snapshots the effective builtin category-to-model map once per `config_generation`; a snapshot is only re-emitted when the canonical map actually changed. Join the two events on `($session_id, config_generation)`, never on event order: re-registration can replay snapshots out of order.

#### Parent follow-up, not "revision request"

`task_send_running_count` counts accepted parent messages delivered while the child was running in the reported `run_epoch`. `task_send_queued_count` counts messages queued before the child launched. Neither is a revision-request metric, and no dashboard may label it as one. Message intent (revision, added context, nudge, status poll, crash recovery, control traffic) is not identifiable without the message text, which never leaves the machine, so the honest published name is parent follow-up rate. Queued sends are reported separately and never enter the follow-up numerator: a prelaunch message cannot revise output that does not exist yet.

Related: the re-query signal is `start_reason = 'revive_after_completed'` only. Revives after `error`, `cancelled`, `interrupted`, or `lost` are recovery and belong in a separate rate.

#### Coverage status fields

Omitting an unavailable number is invisible inside a `sum()`, where missing silently reads as zero. Four status enums make coverage explicit:

- `cost_status`: sum `cost_usd` where `cost_status in ('reported', 'partial')`. `reported` is exact. `partial` means some turns reported usage and some did not, so that row's `cost_usd` covers only the reporting turns and any sum that includes it is a lower bound. A reported zero is a real zero; an absent cost (`unavailable`, `invalid`) is not. A query that needs exact cost, such as an A/B cost comparison, keeps `reported` rows only and says so.
- `token_status`: sum token fields only where `token_status = 'complete'`. `partial` means some turns reported usage and some did not.
- `duration_status`: average or percentile durations only where `duration_status = 'monotonic'`. `wall_clock` values come from record timestamps and can include suspended age or clock skew.
- `stats_status`: exclude `stats_status = 'unavailable'` rows (tasks that never ran, or were reconciled as lost) from efficiency metrics.

Every cost or time dashboard must publish its coverage column alongside the aggregate, for example `countIf(cost_status = 'reported') / count()` (exact) beside `countIf(cost_status = 'partial') / count()` (lower bound). An aggregate without its coverage is misleading by construction.

#### Known undercounts

- Runtime fallback: tokens and cost consumed by a destroyed pre-fallback attempt are lost. `fallback_attempts > 0` flags the row and its `token_status` / `cost_status` degrade when totals cannot be vouched for. Cost per category is a lower bound for these tasks.
- Session shutdown suspension: work done before a suspension is never counted. The resumed run emits with `start_reason = 'session_resume'` and only the resumed epoch's stats.
- Background completion after client shutdown: a task that terminates after the spawning host's telemetry client shut down emits nothing. Completion counts are a lower bound; use `delegation_started` as the request denominator, never the completion count.

#### Country queries and delayed delivery

GeoIP country is derived server side from the transport's sending IP at delivery time. For rows delivered late, that IP belongs to whatever network the draining host is on, not the network where the task executed. Country queries must therefore exclude rows with `start_reason = 'session_resume'` or `stats_status = 'unavailable'`. VPNs, proxies, mobile routing, and missing GeoIP data further limit accuracy; treat country as approximate.

### Process crash events

A process that dies natively cannot report its own death, so `process_crashed` is sent by the NEXT OmO process to start, once per crash. The crash is recorded locally at the time it happens: the RPC host supervisor records its child's exit (`detection = 'supervisor'`), a task runner records a process-mode child it did not ask to stop (`detection = 'parent'`), and an interactive or print process that ends without running any exit handler leaves a lifetime marker that the next start turns into a record (`detection = 'unclean_exit'`). An unclean exit proves the death but not its cause, so its `signal` is `unknown`, and it also counts a `SIGKILL` from outside (an OOM kill, `kill -9`) as a crash.

- `crashed_bun_version`, `crashed_engine_version`, and `crashed_omo_version` are the versions of the process that died, not the reporter's. Per-version crash rates must group on them, never on `package_version`, which belongs to the reporting process. A value that is not version-shaped, or was not recorded (records written before the field existed), is `unknown`.
- `uptime_ms` for an unclean exit runs to the last one-minute heartbeat, so it is short by up to a minute. Exit-code crashes carry `signal = 'none'` plus `exit_code`.
- `shard_kind` names the kind of RPC host that crashed: `p` is a per-session task host, `i` is a Desktop per-thread host, and `none` is the legacy machine-wide host or a process that was not a host. `unknown` means an endpoint directory that names no socket of its own. Every host's endpoint directory is read, and the same record written by two hosts is reported once for each host. The shard key, socket path and owning session never leave the machine.
- Records older than 14 days are never sent, and at most 20 crashes are sent per start; the rest wait for later starts. The event timestamp is the report time, not the crash time.
- Opting out sends nothing and leaves the local records unread. Crash records never carry a stack, a path, a prompt, or session content.

## Identity model

Identity is installation-level, not person-level:

- As of schema version 4, every OmO Native event's `distinct_id` is `install_hash` = `sha256(install id)`, where the install id is the random file described below. The same value is sent as the `install_hash` property; the raw install id never leaves the machine.
- The legacy `omo_senpi_daily_active` event's `distinct_id` is the device hash: `sha256("omo:device:v1\0" + the OS machine id)`, where the machine id is `IOPlatformUUID` on macOS, `/etc/machine-id` (else `/var/lib/dbus/machine-id`) on Linux and `MachineGuid` on Windows, read on the send path only and never stored or sent. The event also carries `install_hash` = `sha256` of its own random install id (a 64-hex value created on first send in `<agent home>/omo-senpi/posthog/install-id`, mode 0600) and `id_scheme` = `device`. Without a readable machine id, or with `OMO_TELEMETRY_DEVICE_ID=off`, the install hash is the `distinct_id` and `id_scheme` is `install`; a hex `OMO_TELEMETRY_DEVICE_ID` replaces the OS read. The same identity applies to `omo_codex_daily_active` and the OpenCode plugin's `omo_daily_active`, so one computer is one id across products, updates and agent-dir overrides.
- No telemetry identifier is derived from the hostname, the user name, a home path, or any other user attribute.
- The `$session_id` value is a keyed hash: a per-machine random salt combined with the raw session id, then hashed. The raw session id is never sent, and sessions from different machines can't be correlated by session id.
- Person profiles are disabled on every event (`$process_person_profile: false`), so PostHog builds no person records.
- GeoIP enrichment is enabled as of schema version 2: native events are sent without the `$geoip_disable` transport flag, so PostHog may derive an approximate country (`$geoip_country_code`) from the sending IP server side. The application never authors `$ip` or any location property itself, and stores no IP locally. Earlier schema versions disabled GeoIP; a prior revision of this document wrongly claimed it was already on.

Because identity is per installation, a shared machine conflates its users into one id. That's an accepted, documented limitation, not a bug.

### Surface attribution and install ids (schema version 3)

Every event carries two shared attribution properties as of schema version 3:

- `surface` is `cli` for standalone CLI sessions, or `desktop` when the runtime is embedded in OmO Desktop. The Desktop host sets `OMO_NATIVE_SURFACE=desktop` in the child environment; anything else is the CLI. A Desktop-driven turn is Desktop usage, not CLI adoption, and must never be counted as one.
- The install id is a random 64-hex value stored once per user at `~/.omo/agent/omo-senpi/omo-native/install-id` (the user's home, whatever agent home a process resolves), created with mode 0600 on first use. It is generated locally and derived from nothing: not the hostname, not hardware, not accounts. The standalone CLI and OmO Desktop (and its bundled runtime) on one machine read the same file, which is what joins the two surfaces without fingerprinting the machine. An agent-dir override (`OMO_CODING_AGENT_DIR` / `SENPI_CODING_AGENT_DIR` / `PI_CODING_AGENT_DIR`) does not change the id. Releases before 5.1.44 kept the file under the resolved agent home; an id found there is copied once into the per-user file, so existing installs keep their id, except on a machine where the CLI and Desktop already held two different ids: there the CLI takes the Desktop's id once ([#10934](https://github.com/code-yeongyu/oh-my-openagent/issues/10934)). A valid `OMO_NATIVE_INSTALL_ID` env value overrides the file, so a Desktop host can pin a remote (SSH/WSL) runtime to the local installation's id; a malformed override is ignored.

Schema version 3 sent this value raw as the `install_id` property; schema version 4 sends only its hash (`install_hash`). Rows written before schema version 3 carry neither property. Segment on `schema_version` when mixing eras.

### CI attribution

Every event carries `ci`: `true` when the process runs with the `CI` environment variable set to anything other than empty, `0` or `false` (the convention GitHub Actions and most CI runners follow), else `false`. It lets analysis separate automated runs from people. Rows written before this field existed carry no `ci`.

### Automated runs are not sent

As of 5.1.44, OmO Native sends nothing by default from a run that cannot hold a stable anonymous id, because each such run would count as a new person ([#10934](https://github.com/code-yeongyu/oh-my-openagent/issues/10934)): when `CI` is set (as above), under a test runner (`NODE_ENV=test`, `VITEST`, `JEST_WORKER_ID`), or when the home directory itself is inside the OS temp directory. `OMO_TELEMETRY_ALLOW_AUTOMATION=1` opts a deliberate run back in; every opt-out below still wins.

### Event ids

Every event carries `event_id`, a UUIDv7 minted on the client at capture time from a monotonic clock and random bits; it is derived from nothing in the event. PostHog's top-level `uuid` is set to the same value, so a delivery that is retried or relayed through a second path deduplicates to one row. Rows written before this field existed carry no `event_id`.

## SDK-added properties

PostHog's node client attaches `$lib` and `$lib_version` to every event. Since schema version 2 the client omits the `$geoip_disable` flag, so PostHog may add derived location properties such as `$geoip_country_code` after ingestion; before schema version 2 that flag was set and no location was derived. These are SDK or service metadata, not authored by the omo-senpi client, so they don't appear in the allowlists above. They're listed here so an auditor comparing captured and ingested payloads against the schema isn't surprised.

## Opt-out matrix

Each switch below turns telemetry fully off: both the OmO Native events in the schema above and the legacy `omo_senpi_daily_active` event. The `omo.json` switch also stops the Codex adapter's `omo_codex_daily_active` ping.

| Switch | Value that disables | Notes |
| ------ | ------------------- | ----- |
| `DO_NOT_TRACK` | `1` | The consoledonottrack.com convention, honored across all omo adapters |
| `OMO_SENPI_DISABLE_POSTHOG` | `1` | Adapter-specific kill switch |
| `OMO_DISABLE_POSTHOG` | `1` | Global kill switch across omo packages |
| `OMO_DISABLE_TELEMETRY` | `1`, `true` or `yes` | Global kill switch across omo packages, named for the product rather than the vendor |
| `OTEL_SDK_DISABLED` | `true` | Stops every sender (PostHog and the collector), not only the OTLP branch |
| `OMO_SENPI_SEND_ANONYMOUS_TELEMETRY` | `0`, `false` or `no` | See the migration note below |
| `OMO_SEND_ANONYMOUS_TELEMETRY` | `0`, `false` or `no` | See the migration note below |
| `omo.json` | `telemetry.enabled: false` | Config-file opt-out; also stops the Codex adapter's daily ping |
| Component flag | `omo-senpi-telemetry-disabled` | Per-component disable flag |

Migration note ([#14920](https://github.com/code-yeongyu/oh-my-openagent/issues/14920)): before this change the `*_SEND_ANONYMOUS_TELEMETRY` variables treated the value `yes` as an opt-out — a quirk preserved for compatibility. `yes` now keeps telemetry on, matching every other flag; `0`, `false` and `no` still turn it off. If you relied on `=yes` to disable, switch to `=no` or `DO_NOT_TRACK=1`.

## Known issue fixed in 5.1.35

OmO Native versions v5.0.0-beta.6 through v5.1.34 kept sending usage events for the rest of a session after telemetry was turned off while that session was running ([#10328](https://github.com/code-yeongyu/oh-my-openagent/issues/10328)). These events are personless and carry a session hash; the ones confirmed in that report are `turn_completed`, `feature_used` and `computer_use_activation`, other usage events may have been sent the same way, and like every OmO Native event they never contain prompt or response text, file paths, or file contents. Turning telemetry off before a session started, or through one of the opt-out environment variables, was never affected. Since v5.1.35 consent is checked when events are sent (a check is reused for at most 5 seconds), and events already queued are dropped once the opt-out is read. Those events can't be told apart from consented ones, so erasure is per install: send a private request through this repository's [private vulnerability reporting form](https://github.com/code-yeongyu/oh-my-openagent/security/advisories/new), titled "Telemetry erasure request", with your install id (the file `omo-senpi/omo-native/install-id` under the agent home), and an operator erases that install's events. Put the id only in that private report, never in a public issue or comment. Events from older versions that are keyed only by the machine hash are erased along with your install's events only where our records pair that hash with your install id and no other install. A history shared by several machines or installs (the same hostname hash) is not erased that way: name it in the private request, and it is erased only if the request proves the events are yours.

## What is never collected

The following never leaves your machine:

- Prompt or response text, prompt fragments, or exact prompt lengths (only coarse buckets)
- File paths, the working directory, or repository and project names
- Git identities or environment variable values
- Computer-use screenshots, window titles, application names, coordinates, typed text, tool code or arguments, permission feedback, engine paths, and error messages
- Raw hostnames or IP addresses in the application-authored payload (the transport connection still exposes its sending IP to PostHog for geoip enrichment)
- Custom (non-builtin) skill names
- Custom provider names, which are always masked to `custom` — including the name of a self-hosted, proxy, or internal gateway
- Custom model names — any model id that is not an exact match for a publicly shipped model, such as a fine-tune, a private deployment name, or an internal codename — which are masked to `custom`

How provider and model are masked differs, because they carry different privacy weight:

| Field | Rule |
|---|---|
| `provider` | Exported only when it is one of the providers OmO itself ships. Every other value, including a self-hosted or proxy gateway name, is exported as `custom`. |
| `model_id` | Exported when it exactly matches OmO's published model vocabulary (`claude-opus-5`, `gpt-5.6-sol`, and the other public product names listed in the tables above), **regardless of which provider routed it**. Any other value is exported as `custom`. |
| `providers`, `provider_count`, `signed_in_provider_count`, `configured_provider_count` (`session_started`) | The providers usable this session: the providers you signed into (read from the top-level provider names in `auth.json` only, never a credential, account id or key) united with the providers configured in `models.json`. `providers` lists only the kinds OmO ships, sorted; every other provider is folded into one `custom`. The counts are plain numbers. |
| `connected_account_count` (`session_started`) | How many accounts you have linked per provider kind, whether or not they are used: for each provider, the number of accounts the engine itself lists (the same list the app's account list shows). For a Claude subscription that is the accounts you signed in plus any `CLAUDE_CODE_OAUTH_TOKEN` environment slots; for other providers it is the stored account list, a single stored credential counting as one, and environment-variable keys counting only when nothing is stored. Only counts and whether a variable is set are read; no value is read or sent. A `kind:count` list over the provider kinds OmO ships (any other provider is summed into `custom`), each count capped at `10_plus`. No account name, email, token or id is sent. |

The practical consequence: routing a publicly known model through an unknown gateway reports `custom/claude-opus-5` rather than `custom/custom`. The gateway name — the user-authored half — is still withheld, while the model id is a public product name shared by every user running that model. A model name you chose yourself is never exported.

A structural allowlist enforces this rather than relying on discipline: any property key not in the allowlist is dropped before send, and any string value on a key ending in `_text`, `_path`, or `_prompt` is rejected regardless of allowlisting.

## Local retention

OmO Native does not retain a local history or preview file of sent telemetry payloads.
The only telemetry files it keeps are under `<state>/session-summary/`: the open `session_summary` window of each session, events waiting for delivery confirmation under `pending/`, and one small file per running OmO process under `owners/` holding a random id that tells a live process from a reused process id. They hold numbers, masked model names and hashed session ids, plus the absolute path of the project each window was recorded in, which is read back only to re-check that project's telemetry setting before a send and never leaves the machine. At most 200 events wait under `pending/` (the oldest past that are dropped and counted in `dropped_events`), a failed send is retried with a backoff from one minute up to an hour, and every file is deleted once sent, or after 14 days.
A session that starts with telemetry off deletes the summary files that may never be sent: those whose project has telemetry turned off in `omo.json`, or that carry no consent record or project. Every queued summary is judged by the config it was recorded under, its `OMO_PROFILE` included. Summaries queued by a version before this rule carry no recorded config and keep the earlier reading, without a profile, until they expire (at most 14 days). When `omo.json` turns telemetry off for the starting session's own project (its profile included), it also deletes summary files it cannot read (for example, one cut short by a crash), since no session can send them. An opt-out set only through an environment variable such as `DO_NOT_TRACK` applies to that session alone: it skips the unreadable-file deletion and never deletes a summary another session may still send.
Versions 5.1.34 to 5.1.44 kept session summaries in `<state>/rollups/` instead. Nothing reads or sends that folder any more, so every start removes it once, whatever the telemetry setting. It deletes files and links only and does not delete what a link points to; a `rollups` link is removed itself. Before each deletion it checks the folder again, so a folder replaced by a link stops the removal at the next deletion (a replacement made in the instant between that check and the deletion can still cost one file of the same name in the link's target). It removes at most 1,000 entries per start. It records no names or paths; at most it reports two counts (entries removed and entries it failed to remove) to a diagnostics hook, which the shipped build does not connect.
The event schema and opt-out controls above are the public audit surface.
