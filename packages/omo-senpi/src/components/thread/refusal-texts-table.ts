import { ADDRESS_TEXTS } from "./address/refusal-texts"
import { CONTROL_TEXTS } from "./control/refusal-texts"
import { RELAY_TEXTS } from "./remote/refusal-texts"

// Every refusal and guidance template, composed from its three owners' tables (#14951). Only the thread client sidecar
// (`live-surface.ts`) imports this module, so the sentences ship in that one file; every other bundle loads them from it
// before a call through `refusal-texts.ts` `loadRefusalTexts()` (#15812).
export const REFUSAL_TEXTS = { ...CONTROL_TEXTS, ...ADDRESS_TEXTS, ...RELAY_TEXTS }

export type RefusalTexts = typeof REFUSAL_TEXTS
