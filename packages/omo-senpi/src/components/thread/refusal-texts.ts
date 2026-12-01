import { THREAD_CLIENT_UNAVAILABLE, type ThreadErrorCode, threadToolFailure, type ThreadToolFailure } from "./errors"
import type { RefusalTexts } from "./refusal-texts-table"
import type { createReceipts } from "./control/receipts"
import type { setModelOn } from "./control/set-model"
import type { runKeyed } from "./control/keyed-run"
import type { setThreadReasoning, unloadThread } from "./control/located-bodies"
import type { archiveThread } from "./tools/archive-ops"

// The one producer of a keyed refusal's sentence (#14951, design lane ruling): each refusal is TEMPLATE DATA with named
// slots, so the same table renders the first answer, a receipt records the template id and slots the producer attached
// (each slot by reference when it is a whole input field, never the text), and a repeat renders from the repeating call's
// own input, byte-equal to the first.

export type RefusalText = {
  readonly code: ThreadErrorCode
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
// the sidecar through this module. The receipt book and its record ship in the same sidecar (#15955): the receipt book a
// call admits through (control/receipt-book.ts) is made by the sidecar's createReceipts once this load has run, and
// thread_set_model's body runs there too (control/operations.ts setModelOn, #14997), as do the keyed path every call runs
// (control/receipt-book.ts runKeyed) and the control bodies that locate their thread first (control/operations.ts, #14951).
const SIDECAR = "#omo-thread-client-runtime"
type ThreadClientRuntime = {
  readonly REFUSAL_TEXTS: RefusalTexts
  readonly createReceipts: typeof createReceipts
  readonly setModelOn: typeof setModelOn
  readonly runKeyed: typeof runKeyed
  readonly setThreadReasoning: typeof setThreadReasoning
  readonly unloadThread: typeof unloadThread
  readonly archiveThread: typeof archiveThread
}
const importSidecar: (specifier: string) => Promise<ThreadClientRuntime> = (specifier) => import(specifier)
let installed: RefusalTexts | undefined
let client: ThreadClientRuntime | undefined
let loading: Promise<ThreadClientRuntime> | undefined

/** Whether this bundle's templates are installed, so a call renders at once without awaiting loadRefusalTexts(). */
export function refusalTextsLoaded(): boolean {
  return installed !== undefined
}

/** Installs the templates refusal(), guidance() and replayRefusal() render from (the sidecar, a test preload). */
export function installRefusalTexts(texts: RefusalTexts): void {
  installed = texts
}

/**
 * Loads the thread client sidecar once. A failed load is not kept, so the next call tries again, and it rejects with
 * THREAD_CLIENT_UNAVAILABLE alone: the import error names files, and every surface answers that code with fixed text.
 */
export function loadThreadClient(): Promise<ThreadClientRuntime> {
  if (client !== undefined) return Promise.resolve(client)
  loading ??= importSidecar(SIDECAR).then(
    (runtime) => (client = runtime),
    () => {
      loading = undefined
      throw new Error(THREAD_CLIENT_UNAVAILABLE)
    },
  )
  return loading
}

/** The thread client sidecar when loadThreadClient() has loaded it, so a call uses it at once. */
export function loadedThreadClient(): ThreadClientRuntime | undefined {
  return client
}

/** Loads the templates from the thread client sidecar once (loadThreadClient()). */
export function loadRefusalTexts(): Promise<void> {
  if (installed !== undefined) return Promise.resolve()
  return loadThreadClient().then((runtime) => installRefusalTexts(runtime.REFUSAL_TEXTS))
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
// Process-wide like control/port.ts's refusal mark (#15955): the receipt book runs in the thread client sidecar, whose
// copy of this module must read the marks the caller's copy made.
const GUIDED = ((globalThis as Record<symbol, unknown>)[Symbol.for("omo.thread.guidance-marks.v1")] ??= new WeakMap<
  object,
  Guided
>()) as WeakMap<object, Guided>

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
// Process-wide, as GUIDED is (#15955).
type Provenance = { readonly id: RefusalId; readonly slots: Readonly<Record<string, string>> }
const PROVENANCE = ((globalThis as Record<symbol, unknown>)[Symbol.for("omo.thread.refusal-provenance.v1")] ??=
  new WeakMap<object, Provenance>()) as WeakMap<object, Provenance>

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
