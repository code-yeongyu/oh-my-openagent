# model-core - Model Resolution (Core)

Decides which model an agent or category runs on, and what that model supports. Pure TypeScript: adapters inject provider state through the `ProviderCache` interface, and the functions in `connected-providers-cache.ts` are deliberate no-op defaults.

## Where to look (under `src/`)

| Task | File |
|------|------|
| Bump the current model of a family | `latest-models.ts` |
| Agent and category fallback chains | `agent-model-requirements.ts`, `category-model-requirements.ts` |
| Resolution pipeline and entry points | `model-resolution-pipeline.ts`, `model-resolver.ts` |
| Matching a requested model to an available one | `model-availability.ts` (`fuzzyMatchModel`), `model-family-matchers.ts` |
| Provider-specific model ids | `provider-model-id-transform.ts` |
| Capability lookup | `model-capabilities/get-model-capabilities.ts`, `model-capability-heuristics.ts`, `model-capability-aliases.ts` |
| Clamping variant, reasoning effort, temperature and so on | `model-settings-compatibility.ts` |
| Provider error classification and runtime fallback | `model-error-classifier.ts`, `runtime-fallback-*.ts` |

## Resolution order

`resolveModelPipeline` returns the first match, with its provenance:

1. The model selected in the UI, then the user's configured model (`override`).
2. The category default, fuzzy-matched against the available models or accepted for a connected provider (`category-default`).
3. The user's `fallback_models`, then the hardcoded chain, on the providers each rung lists (`provider-fallback`).
4. The system default (`system-default`).

`resolveModel()` is only the simple user, inherited, system-default choice.

## Rules

- Take the current member of a family from `LATEST_MODEL_BY_FAMILY`. `script/latest-model-ids-audit.test.ts` rejects a literal copy elsewhere. Rungs that pin an older model on purpose stay literal.
- A rung that names the latest member of a family resolves to the newest GA member its provider lists, never to an older one (#16240). `-preview`, `-beta` and dated ids never match.
- `fuzzyMatchModel` tries an exact match, then an exact model id, then a substring. Ties go to the caller's provider order, then to the shorter model id; the provider name never decides.
- Deprecated Haiku and GPT nano entries must not route through the `opencode` provider (`model-requirements-deprecated-routing.test.ts`).
- Capability sources rank runtime metadata, runtime snapshot, bundled snapshot, then family heuristics. Overrides exist for providers that misreport: GitHub Copilot GPT models are capped at `high` because its backend hangs on `xhigh` and `max`.
- Lookup tries the exact id first, then the id without its provider prefix or reasoning suffix, so `:high` still finds the bare entry. A provider-qualified snapshot entry beats a bare one.
- `resolveCompatibleModelSettings()` applies family aliases first, then explicit metadata, then family caps. An unknown family drops the value with `unknown-model-family`.
- Do not broaden the substring matching in `model-error-classifier.ts`. A provider's "forbidden" is retryable; a filesystem "forbidden" is not.
