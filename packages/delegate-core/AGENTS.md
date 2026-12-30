# delegate-core - Delegate Model Selection and Retry Guidance (Core)

Two pure functions for the `task`/delegate tool, with no state or IO and every dependency injected:

- `resolveModelForDelegateTask` (`src/model-selection.ts`) picks the model for a category or agent delegation.
- `detectDelegateTaskError` (`src/retry-patterns.ts`) and `buildRetryGuidance` (`src/retry-guidance.ts`) recognize a failed `task()` call by its error text and build the corrective hint. Changing an error message in a task tool can break a pattern here.

Consumers: `omo-opencode` (`src/tools/delegate-task/`, `src/hooks/delegate-task-retry/`), `senpi-task` (category and agent resolution) and `omo-senpi` (`src/components/model-profile/`). Codex does not use it.

## Resolution order

1. The user's model override. If it is unreachable, the first reachable `userFallbackModels` entry.
2. `{ skipped: true }` when no model or provider cache exists yet.
3. The category default: returned as is when the user configured it, otherwise matched against the available models.
4. The user's `fallback_models`.
5. The `fallbackChain`, rung by rung, on the providers each rung lists.
6. The system default, then `undefined`.

## NOTES

- **Cold-cache `skipped` sentinel:** the caller must wait for the model cache instead of picking a model.
- **`-high` category defaults** are never downgraded: when only the base model matches, the `-high` id is returned.
- **Variant propagation:** a matched `DelegateFallbackEntry`'s variant flows through to the result.
- **Fallback-chain provider shaping:** each entry's model passes through `transformModelForProvider` before exact matching, so provider-prefixed IDs (e.g. Vercel `openai/gpt-5.6-sol`) resolve on the owning entry. A rung resolves only on the providers it lists (#9146): a gateway re-publishing the model (`openrouter/anthropic/claude-opus-5.6`) or any other unlisted provider is never selected. `allowUnlistedProviders: true` opts back into cross-provider fuzzy matching for callers whose rungs are the user's own selection (the omo-senpi `model_profile` matcher); that step skips providers holding a later dedicated rung for the same model, so the earlier variant is kept.
- **Family rungs follow new releases (#16240):** a builtin rung or category default that names the latest member of a family resolves to the newest member its provider lists. Pass `literalRungs: true` for chains built from the user's own selection, which must stay on the exact model named.
