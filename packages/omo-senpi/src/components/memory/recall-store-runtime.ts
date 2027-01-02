// Sidecar entry for the persisted recall terms, compiled memory blocks and the bounded session window,
// bundled as extensions/omo-recall-store.js and imported through `#omo-recall-store-runtime` on the first
// corpus load or hook read (see ./recall-store-runtime-loader.ts and ./session-window-runtime-loader.ts).

export { CompiledBlockStore, NoteTexts, RecallTermPersistence } from "@oh-my-opencode/memory-core/recall-store"
// memory-core's `#memory-external-projection` (the <external_projection> renderer) maps here in the plugin manifest,
// so the compiled-block path loads one sidecar for both.
export {
  readAgreementProjection,
  renderExternalProjection,
  renderExternalProjectionStats,
} from "@oh-my-opencode/memory-core/external-projection"

// The recall watcher's incremental branch facts, loaded with this sidecar so omo.js stays under its byte budget.
export { forgetSessionWindow, readSessionWindow, sessionBranchReader } from "./session-window"
