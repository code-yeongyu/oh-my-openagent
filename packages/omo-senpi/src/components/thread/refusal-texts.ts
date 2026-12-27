import { THREAD_CLIENT_UNAVAILABLE, type ThreadErrorCode, threadToolFailure, type ThreadToolFailure } from "./errors"
import type { ThreadOperationErrorCode } from "./operation-errors"
import type { RefusalTexts } from "./refusal-texts-table"

// The one producer of a keyed refusal's sentence (#14951, design lane ruling): each refusal is TEMPLATE DATA with named
// slots, so the same table renders the first answer, a receipt records the template id and slots the producer attached
// (each slot by reference when it is a whole input field, never the text), and a repeat renders from the repeating call's
// own input, byte-equal to the first.

export type RefusalText = {
  readonly code: ThreadOperationErrorCode
  /** `{slot}` fills a value; `{{` and `}}` are literal braces. */
  readonly message: string
  readonly next_action: string
}

/** A guidance sentence an ok answer carries (a field such as a prompt's `next_action`), rendered like a refusal's. */
export type GuidanceText = {
  /** `{slot}` fills a value; `{{` and `}}` are literal braces. */
  readonly guidance: string
}

type TextKey = Extract<keyof RefusalTexts, string>
export type RefusalId = { [K in TextKey]: RefusalTexts[K] extends RefusalText ? K : never }[TextKey]
export type GuidanceId = { [K in TextKey]: RefusalTexts[K] extends GuidanceText ? K : never }[TextKey]
// The tables are not bundled here (#15812): the thread client sidecar (`live-surface.ts`) holds them and installs its own
// copy when it is evaluated; every other bundle awaits loadRefusalTexts() before a call that may render, so refusal() can
// stay synchronous (a call site composes one rendered sentence into another). Each bundle's copy of this module keeps
// its own installed table. The sidecar is named by its import-map alias in a non-literal import, as omo-ai/sdk names its
// config runtime (#15737): each package maps the alias to the file it ships, and no bundle or module graph inlines or walks
// the sidecar through this module.
let sidecar = "#omo-thread-client-runtime"
const importSidecar: (specifier: string) => Promise<Record<string, unknown>> = (specifier) => import(specifier)
let installed: RefusalTexts | undefined
let loading: Promise<void> | undefined

/**
 * Other bundles use their package import map; the compiled launcher supplies its provisioned file URL. Neither
 * specifier is a literal import that would inline the table. A failed load reveals no module or file name.
 */
export function loadThreadClientSidecar<T = Record<string, unknown>>(specifier = sidecar): Promise<T> {
  return importSidecar(specifier).catch(() => {
    throw new Error(THREAD_CLIENT_UNAVAILABLE)
  }) as Promise<T>
}

/** Whether this bundle's templates are installed, so a call renders at once without awaiting loadRefusalTexts(). */
export function refusalTextsLoaded(): boolean {
  return installed !== undefined
}

/** Installs the templates refusal() and replayRefusal() render from (the sidecar, a test preload). */
export function installRefusalTexts(texts: RefusalTexts): void {
  installed = texts
}

/**
 * Loads the templates from the thread client sidecar once. A failed load is not kept, so the next call tries again, and it
 * rejects with THREAD_CLIENT_UNAVAILABLE alone: the import error names files, and every surface answers that code with
 * fixed text.
 */
export function loadRefusalTexts(specifier = sidecar): Promise<void> {
  if (installed !== undefined) return Promise.resolve()
  loading ??= loadThreadClientSidecar<{ readonly REFUSAL_TEXTS?: RefusalTexts }>(specifier)
    .then((runtime) => {
      installRefusalTexts(sidecarTable(runtime))
      // Later lazy controls (setModelOn) must read the same validated sidecar, including inside a compiled binary.
      sidecar = specifier
    })
    .catch(() => {
      // A failed import and a sidecar without the table both leave nothing installed, so the next call loads again.
      loading = undefined
      throw new Error(THREAD_CLIENT_UNAVAILABLE)
    })
  return loading
}

/**
 * The table a loaded sidecar exports. A sidecar without one (an older omo-thread-client.js beside a newer bundle) is a load
 * that failed: the caller answers the fixed THREAD_CLIENT_UNAVAILABLE text, and the next call loads again.
 */
export function sidecarTable(runtime: { readonly REFUSAL_TEXTS?: RefusalTexts } | undefined): RefusalTexts {
  const table = runtime?.REFUSAL_TEXTS
  if (table?.["address.no_device"]?.code !== "not_found") throw new Error(THREAD_CLIENT_UNAVAILABLE)
  return table
}

function texts(): RefusalTexts {
  if (installed === undefined) throw new Error(THREAD_CLIENT_UNAVAILABLE)
  return installed
}

/** What a repeat answers for a refusal no template produced (an engine's own message): fixed text for its code. */
const FIXED_TEXT: Readonly<Partial<Record<ThreadErrorCode, Omit<RefusalText, "code">>>> = {}

const SLOT = /\{\{|\}\}|\{([a-z_]+)\}/g

function fill(template: string, slots: Readonly<Record<string, string>>): string {
  return template.replace(SLOT, (token, name: string | undefined) => {
    if (name === undefined) return token === "{{" ? "{" : "}"
    const value = slots[name]
    if (value === undefined) throw new Error(`refusal template slot ${name} has no value`)
    return value
  })
}

/** A guidance sentence, rendered from its template: the one producer of that sentence. */
export function guidance(id: GuidanceId, slots: Readonly<Record<string, string>>): string {
  const text: GuidanceText = texts()[id]
  return fill(text.guidance, slots)
}

type Guided = { readonly field: string; readonly id: GuidanceId; readonly slots: Readonly<Record<string, string>> }
// Each object whose `field` guidance() rendered, with the template and slots, out of band like a refusal's provenance.
const GUIDED = new WeakMap<object, Guided>()

/** `object` with `field` set to the guidance `id` renders, the template and slots kept for a receipt to record. */
export function withGuidance<T extends object>(
  object: T,
  field: string,
  id: GuidanceId,
  slots: Readonly<Record<string, string>>,
): T {
  const guided = { ...object, [field]: guidance(id, slots) }
  GUIDED.set(guided, { field, id, slots: { ...slots } })
  return guided
}

/** Which field of `object` guidance() rendered, with its template and slots; none for any other object. */
export function guidanceOf(object: object): Guided | undefined {
  return GUIDED.get(object)
}

/** A refusal's first answer: the one producer of its sentence. */
export function refusal(
  id: RefusalId,
  slots: Readonly<Record<string, string>> = {},
  details?: Readonly<Record<string, unknown>>,
): ThreadToolFailure {
  const text: RefusalText = texts()[id]
  const failure = threadToolFailure(text.code, fill(text.message, slots), fill(text.next_action, slots), details)
  PROVENANCE.set(failure, { id, slots: { ...slots } })
  return failure
}

// Each failure refusal() produced, with its template id and slots: out of band, so it never serialises into an answer, and
// never recovered by parsing a sentence back (a slot value is caller input and can look like the template around it).
const PROVENANCE = new WeakMap<object, { readonly id: RefusalId; readonly slots: Readonly<Record<string, string>> }>()

/** Where `failure` came from, when refusal() produced it; a failure built any other way has none. */
export function provenanceOf(
  failure: object,
): { readonly id: RefusalId; readonly slots: Readonly<Record<string, string>> } | undefined {
  return PROVENANCE.get(failure)
}

/** `to`, carrying `from`'s provenance: for a path that rebuilds a failure as a new object (a spread drops the entry). */
export function carryProvenance<T extends object>(from: object, to: T): T {
  const known = PROVENANCE.get(from)
  if (known !== undefined) PROVENANCE.set(to, known)
  return to
}

/** `failure` with `details` merged in, keeping its provenance (a spread alone would drop it). */
function withDetails(failure: ThreadToolFailure, details: Readonly<Record<string, unknown>>): ThreadToolFailure {
  return carryProvenance(failure, { ...failure, details: { ...failure.details, ...details } })
}

/** A repeat of a refusal: its template filled again; a code with no template answers its fixed text. */
export function replayRefusal(
  code: ThreadErrorCode,
  id: RefusalId | undefined,
  slots: Readonly<Record<string, string>>,
  details?: Readonly<Record<string, unknown>>,
): ThreadToolFailure {
  if (id !== undefined) return refusal(id, slots, details)
  const fixed = FIXED_TEXT[code] ?? {
    message: `The first call under this idempotency key was refused with ${code}.`,
    next_action: "Retry with a new idempotency_key after addressing the refusal.",
  }
  return threadToolFailure(code, fixed.message, fixed.next_action, details)
}
