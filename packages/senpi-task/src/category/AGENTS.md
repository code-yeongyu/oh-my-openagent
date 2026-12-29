# category: builtin categories and their model gates

`resolveCategory` (`resolver.ts`) turns a category name into a model, fallback list and prompt append. Definitions live in `anthropic-categories.ts`, `openai-categories.ts` and `google-categories.ts`; chains live in `fallback-chains.ts`.

## When a builtin is available

Two independent checks run at spawn time against the live registry:

- **Model gate.** A definition may set `requiresModel` to one id or a list, any one of which opens the category. `architect` and `deep` are gated. A closed gate answers `model_unavailable` and never falls through to the fallback chain.
- **Chain viability.** `isCategoryChainViable` (`builtins.ts`) drops any builtin, gated or not, whose chain has no rung the registry can serve.

Rules that are easy to break:

- Any explicit `categories.<name>` entry in `omo.json` bypasses both checks, even one that only sets a description.
- A gate or rung counts only a model served by a provider that the category's chain lists. A gateway re-publishing the model, such as `openrouter/anthropic/...`, opens nothing (#9146).
- Keep each gated category's chain within its own model family, so a missing model removes the lane instead of serving another lane's model under its name.
- `deep` sets `exactModels`, so a `-fast` variant never stands in for the listed model (#14155). A newer GA member of the same family does count (#16240).
- The task tool description is built before the registry exists. `listTaskCategories` therefore still lists gated builtins, annotated with the required models. Spawn-time `resolveCategory` is the only authoritative gate.
- `resolveAvailableCategoryNames` is the public entry for the gated list. It degrades to the ungated list if the registry call throws.

## Fallback chains

- `fallback-chains.ts` mirrors `packages/model-core/src/category-model-requirements.ts` by hand. The header comment lists every intended Senpi-only difference; update both files together.
- Provider order inside a rung is the ranking. Subscription lanes come first: `anthropic-subscription` for Claude (#8051), and `chatgpt-subscription` directly followed by `openai` for GPT (#8300, #8734). Reordering them sends delegated work to metered billing.

## Prompt appends

- `deep` and `unspecified-high` choose their append from the resolved model through `resolvePromptAppend`. Every other category uses one generic append.
- The retired names `deep-low` and `deep-high` load as `deep` (#16620).
