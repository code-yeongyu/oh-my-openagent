import {
  type CeremonyClock,
  type EnableOutcome,
  enableSync,
  joinAccount,
  type JoinOutcome,
} from "../memory-core/src/sync/account/index.ts"
import type { RootChangeNotice } from "../memory-core/src/sync/crypto/trust-pin.ts"
import { createPhraseGenesisBridge } from "../memory-core/src/sync/genesis/phrase-bridge.ts"
import { type PhraseGate, readServiceFloor } from "../memory-core/src/sync/genesis/phrase-gate.ts"
import type { SyncContext } from "./sync-context"
import { lazyTerminalSurface, openControllingTerminal, type PhraseTerminal } from "./sync-phrase-tty"
import { voidNoticeAcknowledged } from "./sync-void-notice"

// The ceremony of sync.enable (#14957): the recovery phrase is created and shown, and a void notice shown and
// acknowledged, on the controlling terminal this port owns (security design 5.1: no phrase sink, nothing through the
// caller). A device that must join opens the request here and hands the code to the caller to compare.

export type EnableRun =
  | { readonly stage: "joined"; readonly via: "genesis" | "join"; readonly notice: RootChangeNotice }
  | { readonly stage: "enable"; readonly outcome: Exclude<EnableOutcome, { kind: "joined" | "join_required" }> }
  | { readonly stage: "join"; readonly outcome: Exclude<JoinOutcome, { kind: "joined" }> }
  | { readonly stage: "notice_declined" }

export type EnablePort = (context: SyncContext, onCode: (code: string) => Promise<void>) => Promise<EnableRun>

export const systemClock: CeremonyClock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}

export type DeviceEnableOptions = {
  readonly clock: CeremonyClock
  readonly open?: () => PhraseTerminal | null
  /** The service floor reader; absent, the service's own accepts_phrase_keys answer, read fresh (#13631). */
  readonly phraseFloor?: PhraseGate["serviceFloor"]
  /** Where the gate's refusal line goes (the CLI's stderr); an SDK root passes none, so nothing is printed. */
  readonly notice?: (line: string) => void
}

export const deviceEnable =
  ({ clock, open = openControllingTerminal, phraseFloor, notice }: DeviceEnableOptions): EnablePort =>
  async (context, onCode) => {
    const surface = lazyTerminalSurface(open, context.account)
    const gate: PhraseGate = {
      // Creation follows the service's own accepts_phrase_keys answer alone; there is no client flag (#14432).
      enabled: true,
      serviceFloor: phraseFloor ?? readServiceFloor,
      refused: (reason, account) =>
        notice?.(`memory sync refused to create a recovery phrase (${reason}) for account ${account}.`),
    }
    const run = () =>
      enableSync({
        ...context,
        method: "phrase",
        phraseGate: gate,
        genesis: {
          prfSupported: false,
          phraseSupported: true,
          createGenesis: async () => ({ ok: false as const, reason: "unavailable" as const }),
          createPhraseGenesis: createPhraseGenesisBridge(surface),
        },
      })
    let outcome: EnableOutcome
    try {
      outcome = await run()
      if (outcome.kind === "acknowledge_required") {
        if (!(await voidNoticeAcknowledged(open, context, outcome.phraseVoid))) return { stage: "notice_declined" }
        outcome = await run()
      }
    } finally {
      surface.done()
    }
    if ("phraseVoid" in outcome && outcome.phraseVoid !== undefined && outcome.kind !== "acknowledge_required")
      await voidNoticeAcknowledged(open, context, outcome.phraseVoid)
    if (outcome.kind === "joined") return { stage: "joined", via: "genesis", notice: outcome }
    if (outcome.kind !== "join_required") return { stage: "enable", outcome }
    const joined = await joinAccount({ ...context, clock, showCode: onCode })
    return joined.kind === "joined"
      ? { stage: "joined", via: "join", notice: joined }
      : { stage: "join", outcome: joined }
  }
